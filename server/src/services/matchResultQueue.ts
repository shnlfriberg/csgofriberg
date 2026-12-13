import { randomUUID } from 'crypto';
import { db } from '../db/knex';
import { duplicateRedisClient, redis, redisKey } from '../redis';
import { invalidateCached } from './queryCache';
import { logTransientError } from './transientLog';
import {
  personalStatsCacheKeysForDifficulty,
} from './statsCache';
import { winningGuessMetricsByPlayer } from './matchGuessMetrics';

export interface MatchResultPayload {
  recordId: string;
  dbType: string;
  boType: number;
  gameMode?: 'classic' | 'relay' | 'relay2v2';
  totalRounds?: number;
  relaySolvedRounds?: number;
  winnerKey: string | null;
  winnerTeam?: 'a' | 'b' | null;
  winnerKeys?: string[];
  reason: string;
  forfeitedKey: string | null;
  participants: {
    key: string;
    userId: number | null;
    name?: string;
    score: number;
    eliminated?: boolean;
    eliminationReason?: 'player_left' | 'disconnect_timeout' | null;
    team?: 'a' | 'b' | null;
  }[];
  reports?: {
    reporterKey: string;
    reportedKey: string;
    description: string;
    createdAt: number;
  }[];
  rounds: Array<{
    round: number;
    targetPlayerId: number;
    winnerKey: string | null;
    reason: string;
    guessesByPlayer: Record<string, number[]>;
    guessTimesByPlayer: Record<string, Array<number | null>>;
    sharedGuesses?: Array<{ actorKey: string; playerId: number; guessedAt: number; guessTime: number }>;
    winnerTeam?: 'a' | 'b' | null;
    teamGuesses?: Record<'a' | 'b', Array<{ actorKey: string; playerId: number; guessedAt: number; guessTime: number }>>;
    teamScores?: { a: number; b: number };
  }>;
}

const STREAM_KEY = redisKey('stream:match-results');
const GROUP = 'match-result-writers';
const consumer = `server-${process.pid}-${randomUUID().slice(0, 8)}`;
const DEAD_LETTER_KEY = redisKey('stream:match-results:dead');
let workerClient: NonNullable<ReturnType<typeof duplicateRedisClient>> | null = null;
let pendingClaimCursor = '0-0';

function normalizeWinnerKeys(value: unknown): string[] {
  const candidates = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? (() => {
          try { return JSON.parse(value); } catch { return []; }
        })()
      : [];
  return Array.isArray(candidates)
    ? candidates.filter((key): key is string => typeof key === 'string' && key.length > 0)
    : [];
}

export async function persistMatchResult(payload: MatchResultPayload): Promise<void> {
  const gameMode = payload.gameMode === 'relay2v2' ? 'relay2v2' : payload.gameMode === 'relay' ? 'relay' : 'classic';
  const totalRounds = payload.totalRounds ?? payload.boType;
  const relaySolvedRounds = payload.relaySolvedRounds ?? 0;
  const winnerKeys = normalizeWinnerKeys(payload.winnerKeys);
  const lastScores = [...payload.rounds].reverse().find(round => round.teamScores)?.teamScores;
  const teamScores = lastScores ? JSON.stringify(lastScores) : null;
  const winner = payload.participants.find((player) => player.key === payload.winnerKey);
  const guessMetrics = winningGuessMetricsByPlayer(payload.rounds);
  const participantUserIds = [...new Set(
    payload.participants.flatMap((player) => (player.userId == null ? [] : [player.userId]))
  )];
  const insertedMatch = await db.transaction(async (trx) => {
    const existingUserIds = new Set<number>();
    if (participantUserIds.length) {
      const users = await trx('users').whereIn('id', participantUserIds).select('id');
      for (const user of users) existingUserIds.add(Number(user.id));
    }
    const reportPayloads = payload.reports ?? [];
    const reportedKeys = [...new Set(reportPayloads.map((report) => report.reportedKey))];
    const whitelistedReportedKeys = new Set<string>();
    if (reportedKeys.length) {
      const rows = await trx('report_whitelist')
        .whereIn('identity_key', reportedKeys)
        .select('identity_key');
      for (const row of rows) whitelistedReportedKeys.add(String(row.identity_key));
    }
    const reportValues = (matchId: number | string) => reportPayloads.map((report) => {
      const autoDismissed = whitelistedReportedKeys.has(report.reportedKey);
      const createdAt = new Date(report.createdAt);
      return {
        match_id: matchId,
        reporter_key: report.reporterKey,
        reported_key: report.reportedKey,
        description: report.description,
        status: autoDismissed ? 'dismissed' : 'pending',
        handled_at: autoDismissed ? createdAt : null,
        created_at: createdAt,
      };
    });
    const persistedUserId = (userId: number | null) => (
      userId != null && existingUserIds.has(userId) ? userId : null
    );
    const participantValues = (player: MatchResultPayload['participants'][number]) => {
      const metrics = guessMetrics.get(player.key);
      return {
        user_id: persistedUserId(player.userId),
        player_key: player.key,
        player_name: player.name ?? '',
        score: player.score,
        is_winner: gameMode === 'relay2v2'
          ? winnerKeys.includes(player.key)
          : gameMode === 'classic' && player.key === payload.winnerKey,
        team: player.team ?? null,
        is_eliminated: player.eliminated === true,
        elimination_reason: player.eliminationReason ?? null,
        winning_guess_sum: metrics?.winningGuessSum ?? 0,
        winning_rounds: metrics?.winningRounds ?? 0,
      };
    };
    const inserted = await trx('match_records')
      .insert({
        room_id: payload.recordId,
        db_type: payload.dbType,
        bo_type: payload.boType,
        game_mode: gameMode,
        total_rounds: totalRounds,
        relay_solved_rounds: relaySolvedRounds,
        winner_id: persistedUserId(winner?.userId ?? null),
        winner_key: payload.winnerKey,
        winner_team: payload.winnerTeam ?? null,
        winner_keys: JSON.stringify(winnerKeys),
        finish_reason: payload.reason,
        forfeited_key: payload.forfeitedKey,
        replay: JSON.stringify(payload.rounds),
        team_scores: teamScores,
      })
      .onConflict('room_id')
      .ignore()
      .returning('id');
    if (!inserted.length) {
      const existing = await trx('match_records')
        .where({ room_id: payload.recordId })
        .first('id');
      if (!existing) return false;
      if (payload.rounds.length) {
        await trx('match_records')
          .where({ id: existing.id })
          .update({ replay: JSON.stringify(payload.rounds), team_scores: teamScores });
        for (const player of payload.participants) {
          const values = participantValues(player);
          await trx('match_players')
            .where({ match_id: existing.id, player_key: player.key })
            .update({
              score: values.score,
              is_winner: values.is_winner,
              is_eliminated: values.is_eliminated,
              elimination_reason: values.elimination_reason,
              team: values.team,
              winning_guess_sum: values.winning_guess_sum,
              winning_rounds: values.winning_rounds,
            });
        }
      }
      const reports = reportValues(existing.id);
      if (reports.length) {
        await trx('match_reports').insert(reports).onConflict(['match_id', 'reporter_key']).ignore();
      }
      return Boolean(payload.rounds.length || reports.length);
    }
    const matchId = typeof inserted[0] === 'object' ? inserted[0].id : inserted[0];
    await trx('match_players').insert(
      payload.participants.map((player) => ({
        match_id: matchId,
        ...participantValues(player),
      }))
    );
    const reports = reportValues(matchId);
    if (reports.length) {
      await trx('match_reports').insert(reports).onConflict(['match_id', 'reporter_key']).ignore();
    }
    return true;
  });
  if (insertedMatch) {
    await invalidateCached(
      ...payload.participants.flatMap((player) => [
        ...personalStatsCacheKeysForDifficulty(player.key, payload.dbType, 'multi'),
        `room-player-performance:${player.key}`,
      ])
    );
  }
}

export async function enqueueMatchResult(payload: MatchResultPayload): Promise<void> {
  const client = redis();
  if (!client) return persistMatchResult(payload);
  try {
    await client.sendCommand([
      'XADD', STREAM_KEY, 'MAXLEN', '~', '10000', '*', 'payload', JSON.stringify(payload),
    ]);
  } catch (err) {
    // A timed-out XADD may still have reached Redis. Direct persistence is safe
    // because match_records.room_id is a stable UUID and the transaction is idempotent.
    console.warn('[match-result] queue unavailable, persisting directly', err);
    await persistMatchResult(payload);
  }
}

interface RawStreamMessage {
  id: string;
  rawPayload: string | null;
}

function extractRawMessages(reply: unknown): RawStreamMessage[] {
  if (!Array.isArray(reply)) return [];
  const messages: RawStreamMessage[] = [];
  for (const stream of reply as any[]) {
    for (const message of stream?.[1] ?? []) {
      const id = typeof message?.[0] === 'string' ? message[0] : null;
      if (!id) continue;
      const fields = Array.isArray(message?.[1]) ? (message[1] as string[]) : [];
      const payloadIndex = fields.indexOf('payload');
      const rawPayload = payloadIndex >= 0 && typeof fields[payloadIndex + 1] === 'string'
        ? fields[payloadIndex + 1]
        : null;
      messages.push({ id, rawPayload });
    }
  }
  return messages;
}

async function deadLetterMessage(
  client: NonNullable<ReturnType<typeof duplicateRedisClient>>,
  messageId: string,
  rawPayload: string,
  err: unknown
): Promise<void> {
  await client.sendCommand([
    'XADD', DEAD_LETTER_KEY, 'MAXLEN', '~', '2000', '*',
    'sourceId', messageId,
    'payload', rawPayload.slice(0, 65_536),
    'error', err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
  ]);
  await client.sendCommand(['XACK', STREAM_KEY, GROUP, messageId]);
}

async function handleMessages(client: NonNullable<ReturnType<typeof duplicateRedisClient>>, reply: unknown) {
  for (const message of extractRawMessages(reply)) {
    let payload: MatchResultPayload;
    try {
      if (!message.rawPayload) {
        throw new SyntaxError('MISSING_MATCH_RESULT_PAYLOAD');
      }
      const parsed = JSON.parse(message.rawPayload);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new SyntaxError('INVALID_MATCH_RESULT_PAYLOAD');
      }
      payload = parsed as MatchResultPayload;
    } catch (err) {
      console.error('[match-result] malformed payload, moving to dead-letter stream', err);
      await deadLetterMessage(client, message.id, message.rawPayload ?? '', err);
      continue;
    }
    try {
      await persistMatchResult(payload);
      await client.sendCommand(['XACK', STREAM_KEY, GROUP, message.id]);
    } catch (err) {
      console.error('[match-result] persist failed, pending for retry', err);
      const pending = await client.sendCommand(['XPENDING', STREAM_KEY, GROUP, message.id, message.id, '1']) as any[];
      const deliveryCount = Number(pending?.[0]?.[3] ?? 1);
      if (deliveryCount >= 10) {
        await deadLetterMessage(client, message.id, message.rawPayload, err);
      }
    }
  }
}

async function claimPending(client: NonNullable<ReturnType<typeof duplicateRedisClient>>) {
  const result = await client.sendCommand([
    'XAUTOCLAIM', STREAM_KEY, GROUP, consumer, '5000', pendingClaimCursor, 'COUNT', '20',
  ]) as any[];
  pendingClaimCursor = typeof result?.[0] === 'string' ? result[0] : '0-0';
  const claimed = result?.[1];
  if (!Array.isArray(claimed) || !claimed.length) return;
  await handleMessages(client, [[STREAM_KEY, claimed]]);
}

async function waitWithTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function initMatchResultWorker(): Promise<() => Promise<void>> {
  const client = duplicateRedisClient('match-result');
  if (!client) return async () => undefined;
  workerClient = client;
  await client.connect();
  try {
    await client.sendCommand(['XGROUP', 'CREATE', STREAM_KEY, GROUP, '0', 'MKSTREAM']);
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes('BUSYGROUP')) throw err;
  }

  let stopping = false;
  let sleepTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveSleep: (() => void) | null = null;

  const loopPromise = (async () => {
    while (!stopping && client.isOpen) {
      try {
        await claimPending(client);
        if (stopping || !client.isOpen) break;
        const reply = await client.sendCommand([
          'XREADGROUP', 'GROUP', GROUP, consumer, 'COUNT', '20', 'BLOCK', '2000',
          'STREAMS', STREAM_KEY, '>',
        ]);
        await handleMessages(client, reply);
      } catch (err) {
        if (!stopping && client.isOpen) {
          logTransientError('[match-result]', err);
          await new Promise<void>((resolve) => {
            resolveSleep = resolve;
            sleepTimer = setTimeout(() => {
              sleepTimer = null;
              resolveSleep = null;
              resolve();
            }, 1000);
          });
        }
      }
    }
  })().catch((err) => logTransientError('[match-result:stopped]', err));

  return async () => {
    stopping = true;
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
      resolveSleep?.();
      resolveSleep = null;
    }
    const active = workerClient;
    workerClient = null;
    await waitWithTimeout(loopPromise, 5_000);
    if (active?.isOpen) {
      await active.disconnect().catch(() => undefined);
    }
    await waitWithTimeout(loopPromise, 1_000);
  };
}
