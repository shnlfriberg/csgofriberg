import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '../../src/db/knex';
import { initDb } from '../../src/db/init';
import { initRedis, redis, redisKey } from '../../src/redis';
import {
  enqueueMatchResult,
  initMatchResultWorker,
  persistMatchResult,
  type MatchResultPayload,
} from '../../src/services/matchResultQueue';

describe('match result persistence', () => {
  beforeAll(async () => {
    await initDb();
  });

  it('persists historical match data when queued user accounts no longer exist', async () => {
    const stamp = Date.now();
    const recordId = `missing-users-${stamp}`;
    const playerA = `u:${900000000 + stamp}`;
    const playerB = `u:${900100000 + stamp}`;
    const missingUserA = 900000000 + stamp;
    const missingUserB = 900100000 + stamp;
    try {
      await persistMatchResult({
        recordId,
        dbType: 'easy',
        boType: 1,
        winnerKey: playerA,
        reason: 'score',
        forfeitedKey: null,
        participants: [
          { key: playerA, userId: missingUserA, name: 'Former A', score: 1 },
          { key: playerB, userId: missingUserB, name: 'Former B', score: 0 },
        ],
        rounds: [],
      });

      const match = await db('match_records').where({ room_id: recordId }).first('id', 'winner_id', 'winner_key');
      const players = await db('match_players')
        .where({ match_id: match.id })
        .select('player_key', 'player_name', 'score', 'is_winner', 'user_id')
        .orderBy('player_key');
      expect(match).toMatchObject({ winner_id: null, winner_key: playerA });
      expect(players).toEqual([
        { player_key: playerA, player_name: 'Former A', score: 1, is_winner: 1, user_id: null },
        { player_key: playerB, player_name: 'Former B', score: 0, is_winner: 0, user_id: null },
      ]);
    } finally {
      await db('match_records').where({ room_id: recordId }).del();
    }
  });

  it('adds reports idempotently when they arrive after the match record', async () => {
    const stamp = Date.now();
    const recordId = `report-persistence-${stamp}`;
    const playerA = `g:report-persist-a-${stamp}`;
    const playerB = `g:report-persist-b-${stamp}`;
    const payload: MatchResultPayload = {
      recordId,
      dbType: 'easy',
      boType: 1,
      winnerKey: playerA,
      reason: 'score',
      forfeitedKey: null,
      participants: [
        { key: playerA, userId: null, name: 'A', score: 1 },
        { key: playerB, userId: null, name: 'B', score: 0 },
      ],
      rounds: [],
    };
    try {
      await persistMatchResult(payload);
      await persistMatchResult({
        ...payload,
        reports: [
          { reporterKey: playerA, reportedKey: playerB, description: 'automation', createdAt: stamp },
          { reporterKey: playerB, reportedKey: playerA, description: '', createdAt: stamp + 1 },
        ],
      });
      await persistMatchResult({
        ...payload,
        reports: [
          { reporterKey: playerA, reportedKey: playerB, description: 'automation', createdAt: stamp },
          { reporterKey: playerB, reportedKey: playerA, description: '', createdAt: stamp + 1 },
        ],
      });

      const match = await db('match_records').where({ room_id: recordId }).first('id');
      const reports = await db('match_reports').where({ match_id: match.id }).orderBy('reporter_key');
      expect(reports.map((report) => ({
        reporterKey: report.reporter_key,
        reportedKey: report.reported_key,
        description: report.description,
        status: report.status,
      }))).toEqual([
        { reporterKey: playerA, reportedKey: playerB, description: 'automation', status: 'pending' },
        { reporterKey: playerB, reportedKey: playerA, description: '', status: 'pending' },
      ]);
    } finally {
      await db('match_records').where({ room_id: recordId }).del();
    }
  });

  it('auto-dismisses reports for whitelisted reported identities', async () => {
    const stamp = Date.now();
    const recordId = `report-whitelist-${stamp}`;
    const playerA = `g:report-whitelist-a-${stamp}`;
    const playerB = `g:report-whitelist-b-${stamp}`;
    try {
      await db('report_whitelist').insert({
        identity_key: playerB,
        display_name: 'Trusted B',
        admin_note: 'trusted',
      });
      await persistMatchResult({
        recordId,
        dbType: 'easy',
        boType: 1,
        winnerKey: playerA,
        reason: 'score',
        forfeitedKey: null,
        participants: [
          { key: playerA, userId: null, name: 'A', score: 1 },
          { key: playerB, userId: null, name: 'B', score: 0 },
        ],
        reports: [
          { reporterKey: playerA, reportedKey: playerB, description: 'trusted target', createdAt: stamp },
        ],
        rounds: [],
      });

      const match = await db('match_records').where({ room_id: recordId }).first('id');
      expect(await db('match_reports').where({ match_id: match.id }).first('status', 'handled_at'))
        .toMatchObject({ status: 'dismissed' });
    } finally {
      await db('match_records').where({ room_id: recordId }).del();
      await db('report_whitelist').where({ identity_key: playerB }).del();
    }
  });

  it('normalizes legacy serialized relay2v2 winner keys before persistence', async () => {
    const stamp = Date.now();
    const recordId = `relay2v2-winners-${stamp}`;
    const playerA = `g:relay2v2-a-${stamp}`;
    const playerB = `g:relay2v2-b-${stamp}`;
    try {
      await persistMatchResult({
        recordId,
        dbType: 'easy',
        boType: 1,
        gameMode: 'relay2v2',
        winnerKey: null,
        winnerTeam: 'a',
        winnerKeys: JSON.stringify([playerA]) as unknown as string[],
        reason: 'score',
        forfeitedKey: null,
        participants: [
          { key: playerA, userId: null, name: 'A', score: 1, team: 'a' },
          { key: playerB, userId: null, name: 'B', score: 0, team: 'b' },
        ],
        rounds: [],
      });
      const match = await db('match_records').where({ room_id: recordId }).first('id', 'winner_keys');
      expect(match.winner_keys).toBe(JSON.stringify([playerA]));
      expect(await db('match_players').where({ match_id: match.id, player_key: playerA }).first('is_winner'))
        .toMatchObject({ is_winner: 1 });
    } finally {
      await db('match_records').where({ room_id: recordId }).del();
    }
  });

  it('dead-letters malformed stream poison pills without blocking valid messages and shuts down cleanly', async () => {
    const connected = await initRedis();
    if (!connected) return;
    const client = redis()!;
    const stamp = Date.now();
    const recordId = `poison-pill-follow-${stamp}`;
    const playerA = `g:poison-a-${stamp}`;
    const playerB = `g:poison-b-${stamp}`;
    const streamKey = redisKey('stream:match-results');
    const deadKey = redisKey('stream:match-results:dead');
    const stop = await initMatchResultWorker();
    try {
      const badId = await client.sendCommand(['XADD', streamKey, '*', 'payload', '{not-valid-json']) as string;
      await enqueueMatchResult({
        recordId,
        dbType: 'easy',
        boType: 1,
        winnerKey: playerA,
        reason: 'score',
        forfeitedKey: null,
        participants: [
          { key: playerA, userId: null, name: 'A', score: 1 },
          { key: playerB, userId: null, name: 'B', score: 0 },
        ],
        rounds: [],
      });
      await vi.waitFor(async () => {
        const persisted = await db('match_records').where({ room_id: recordId }).first('id');
        expect(persisted).toBeDefined();
      }, { timeout: 5_000 });
      await vi.waitFor(async () => {
        const deadEntries = await client.sendCommand(['XRANGE', deadKey, '-', '+']) as any[];
        const matched = deadEntries.some((entry) => {
          const fields = entry?.[1] as string[] | undefined;
          const idx = fields?.indexOf('sourceId') ?? -1;
          return idx >= 0 && fields?.[idx + 1] === badId;
        });
        expect(matched).toBe(true);
      }, { timeout: 5_000 });
      const pending = await client.sendCommand(['XPENDING', streamKey, 'match-result-writers', badId, badId, '1']) as any[];
      expect(pending).toEqual([]);
    } finally {
      await stop();
      await db('match_records').where({ room_id: recordId }).del();
    }
  });
});
