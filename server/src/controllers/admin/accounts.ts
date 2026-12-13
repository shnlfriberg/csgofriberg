import { z } from 'zod';
import { db } from '../../db/knex';
import { userNameFromUsername } from '../../middleware/auth';
import { asyncHandler, HttpError } from '../../middleware/common';
import { getPlayerPerformance } from '../../services/playerPerformance';
import { history as chainHistory } from '../../../../games/cs-chain/server/stats';
import { replayPage as gridReplays } from '../../../../games/grid/server/stats';
import { DIFFICULTY_LEVELS } from '../../difficulties';
import {
  compareLeaderboardEntries,
  countPublicUsersAhead,
  LEADERBOARD_TOP_LIMIT,
  loadTopLeaderboard,
  type LeaderboardEntry,
} from '../../services/leaderboardCache';
import { userListQuerySchema, userGameListQuerySchema, idParamsSchema } from '../../routes/adminSchemas';
import { matchPlayerDisplayId } from './helpers';
import { adminGameAnswerName } from './gameViews';

export const listUsers = asyncHandler(async (req, res) => {
    const parsed = req.query as unknown as z.infer<typeof userListQuerySchema>;
    const { pageSize, search } = parsed;
    const query = db('users');
    if (search) {
      query.where((builder) => {
        builder.whereILike('username', `%${search}%`)
          .orWhereILike('display_id', `%${search}%`)
          .orWhereILike('email', `%${search}%`);
      });
    }
    const countRow = await query.clone().count({ count: 'id' }).first();
    const total = Number(countRow?.count ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(parsed.page, totalPages);
    const users = await query.clone()
      .select('id', 'username', 'display_id', 'role', 'leaderboard_hidden', 'matchmaking_restricted', 'email', 'email_verified_at', 'banned_at', 'created_at')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    res.json({
      users: users.map((user) => ({
        id: Number(user.id),
        username: user.username,
        displayId: user.display_id || userNameFromUsername(user.username),
        role: user.role,
        leaderboardHidden: Boolean(user.leaderboard_hidden),
        matchmakingRestricted: Boolean(user.matchmaking_restricted),
        email: user.email ?? null,
        emailVerified: Boolean(user.email_verified_at),
        banned: Boolean(user.banned_at),
        createdAt: user.created_at,
      })),
      total,
      page,
      pageSize,
      totalPages,
    });
  });

export const getUserStats = asyncHandler(async (req, res) => {
    const { id } = req.params as unknown as z.infer<typeof idParamsSchema>;
    const user = await db('users')
      .where({ id })
      .first('id', 'username', 'display_id', 'role', 'leaderboard_hidden', 'matchmaking_restricted', 'email', 'email_verified_at', 'banned_at', 'created_at');
    if (!user) throw new HttpError(404, 'USER_NOT_FOUND');
    res.json({
      user: {
        id: Number(user.id),
        username: user.username,
        displayId: user.display_id || userNameFromUsername(user.username),
        role: user.role,
        leaderboardHidden: Boolean(user.leaderboard_hidden),
        matchmakingRestricted: Boolean(user.matchmaking_restricted),
        email: user.email ?? null,
        emailVerified: Boolean(user.email_verified_at),
        banned: Boolean(user.banned_at),
        createdAt: user.created_at,
      },
      stats: await getPlayerPerformance({
        key: `u:${user.id}`,
        userId: Number(user.id),
        name: user.username,
      }),
    });
  });

async function gridHistory(owner: string, page: number, pageSize: number) {
  const { items, hasNext } = await gridReplays(owner, 'all', undefined, page, pageSize);
  return { type: 'grid', page, pageSize, hasNext, items: items.map(row => ({ ...row, type: 'grid' })) };
}

export function normalizeAccountGameMode(gameMode: unknown): 'relay' | 'relay2v2' | 'classic' {
  if (gameMode === 'relay' || gameMode === 'relay2v2') return gameMode;
  return 'classic';
}

type AccountHistoryTarget =
  | { kind: 'user'; userId: number; identityKey: string }
  | { kind: 'guest'; guestKey: string; identityKey: string };

async function listAccountGames(
  target: AccountHistoryTarget,
  parsed: z.infer<typeof userGameListQuerySchema>,
) {
  const { type, page, pageSize } = parsed;
  if (type === 'cs-chain') return chainHistory(target.identityKey, undefined, page, pageSize);
  if (type === 'grid') return gridHistory(target.identityKey, page, pageSize);
  const offset = (page - 1) * pageSize;

  if (type === 'single') {
    const query = db('games as g')
      .join('players as p', 'p.id', 'g.target_player_id')
      .whereNot('g.status', 'playing')
      .orderBy('g.finished_at', 'desc')
      .orderBy('g.id', 'desc')
      .offset(offset)
      .limit(pageSize + 1)
      .select(
        'g.id',
        'g.mode',
        'g.variant',
        'g.status',
        'g.guess_count as guessCount',
        'g.question_count as questionCount',
        'g.answer_snapshot',
        'g.finished_at as finishedAt',
        'p.nickname as answer'
      );
    if (target.kind === 'user') query.where('g.user_id', target.userId);
    else query.where('g.guest_key', target.guestKey);

    const rows = await query;
    return {
      type,
      page,
      pageSize,
      hasNext: rows.length > pageSize,
      items: rows.slice(0, pageSize).map(({ answer_snapshot, ...row }) => ({
        type: 'single',
        ...row,
        answer: adminGameAnswerName({ ...row, answer_snapshot }),
      })),
    };
  }

  const multiQuery = db('match_players as me')
    .join('match_records as m', 'm.id', 'me.match_id')
    .orderBy('m.created_at', 'desc')
    .orderBy('m.id', 'desc')
    .offset(offset)
    .limit(pageSize + 1)
    .select(
      'm.id',
      'm.db_type as mode',
      'm.bo_type as boType',
      'm.game_mode as gameMode',
      'm.total_rounds as totalRounds',
      'm.relay_solved_rounds as relaySolvedRounds',
      'm.created_at as finishedAt',
      'me.score as meScore',
      'me.is_winner as meWinner'
    );
  if (target.kind === 'user') multiQuery.where('me.user_id', target.userId);
  else multiQuery.where('me.player_key', target.identityKey);

  const rows = await multiQuery;
  const visibleRows = rows.slice(0, pageSize);
  const matchIds = visibleRows.map((row) => Number(row.id));
  const opponents = matchIds.length
    ? await db('match_players as opponent')
      .leftJoin('users as opponent_user', 'opponent_user.id', 'opponent.user_id')
      .whereIn('opponent.match_id', matchIds)
      .whereNot('opponent.player_key', target.identityKey)
      .select(
        'opponent.match_id as matchId',
        'opponent.player_key as key',
        'opponent.player_name as name',
        'opponent.score',
        'opponent.is_winner as isWinner',
        'opponent_user.username'
      )
    : [];
  const opponentByMatch = new Map(opponents.map((row) => [Number(row.matchId), row]));
  return {
    type,
    page,
    pageSize,
    hasNext: rows.length > pageSize,
    items: visibleRows.map((row) => {
      const opponent = opponentByMatch.get(Number(row.id));
      const gameMode = normalizeAccountGameMode(row.gameMode);
      return {
        type: 'multi',
        id: Number(row.id),
        mode: row.mode,
        boType: Number(row.boType),
        gameMode,
        totalRounds: Number(row.totalRounds),
        relaySolvedRounds: Number(row.relaySolvedRounds),
        finishedAt: row.finishedAt,
        result: gameMode === 'relay'
          ? 'cooperative'
          : Boolean(row.meWinner) ? 'won' : Boolean(opponent?.isWinner) ? 'lost' : 'draw',
        me: { score: Number(row.meScore) },
        opponent: opponent
          ? { displayId: matchPlayerDisplayId(opponent), score: Number(opponent.score) }
          : null,
      };
    }),
  };
}

export const listUserGames = asyncHandler(async (req, res) => {
  const { id } = req.params as unknown as z.infer<typeof idParamsSchema>;
  const parsed = req.query as unknown as z.infer<typeof userGameListQuerySchema>;
  if (!(await db('users').where({ id }).first('id'))) throw new HttpError(404, 'USER_NOT_FOUND');
  res.json(await listAccountGames({ kind: 'user', userId: id, identityKey: `u:${id}` }, parsed));
});

async function loadUserOwnLeaderboardStats(
  userId: number,
  enabledKeys: string[],
): Promise<Map<string, Omit<LeaderboardEntry, 'displayId'>>> {
  const stats = new Map<string, Omit<LeaderboardEntry, 'displayId'>>();
  if (!enabledKeys.length) return stats;
  const [singleRows, multiRows] = await Promise.all([
    db('games as g')
      .where('g.user_id', userId)
      .where('g.variant', 'classic')
      .whereNot('g.status', 'playing')
      .whereIn('g.mode', enabledKeys)
      .groupBy('g.mode')
      .select('g.mode as difficulty')
      .count({ total: '*' })
      .sum({ wins: db.raw("case when g.status = 'won' then 1 else 0 end") })
      .avg({ avgGuesses: db.raw("case when g.status = 'won' then g.guess_count else null end") }),
    db('match_players as mp')
      .join('match_records as m', 'm.id', 'mp.match_id')
      .where('mp.user_id', userId)
      .where('m.game_mode', 'classic')
      .whereIn('m.db_type', enabledKeys)
      .groupBy('m.db_type')
      .select('m.db_type as difficulty')
      .count({ total: '*' })
      .sum({ wins: db.raw('case when mp.is_winner then 1 else 0 end') }),
  ]);
  for (const row of singleRows as any[]) {
    const total = Number(row.total);
    const wins = Number(row.wins ?? 0);
    stats.set(`single:${String(row.difficulty)}`, {
      id: userId,
      total,
      wins,
      winRate: total ? wins / total : 0,
      avgGuesses: row.avgGuesses == null ? null : Number(row.avgGuesses),
    });
  }
  for (const row of multiRows as any[]) {
    const total = Number(row.total);
    const wins = Number(row.wins ?? 0);
    stats.set(`multi:${String(row.difficulty)}`, {
      id: userId,
      total,
      wins,
      winRate: total ? wins / total : 0,
      avgGuesses: null,
    });
  }
  return stats;
}

export const getUserLeaderboards = asyncHandler(async (req, res) => {
  const { id } = req.params as unknown as z.infer<typeof idParamsSchema>;
  const user = await db('users').where({ id }).first('id', 'leaderboard_hidden');
  if (!user) throw new HttpError(404, 'USER_NOT_FOUND');

  const leaderboardHidden = Boolean(user.leaderboard_hidden);
  const enabledDifficulties = DIFFICULTY_LEVELS.filter((difficulty) => difficulty.isEnabled);
  const enabledKeys = enabledDifficulties.map((difficulty) => difficulty.key);

  const ownStats = await loadUserOwnLeaderboardStats(id, enabledKeys);

  const entries = await Promise.all(
    enabledDifficulties.flatMap((difficulty) =>
      (['single', 'multi'] as const).map(async (mode) => {
        const board = await loadTopLeaderboard(mode, difficulty.key);
        const topIndex = board.top.findIndex((entry) => entry.id === id);
        if (!leaderboardHidden) {
          if (topIndex >= 0) {
            const own = board.top[topIndex];
            return {
              mode,
              difficulty: difficulty.key,
              rank: topIndex + 1,
              totalRanked: board.totalRanked,
              total: own.total,
              wins: own.wins,
              winRate: own.winRate,
              avgGuesses: own.avgGuesses,
            };
          }
          const own = ownStats.get(`${mode}:${difficulty.key}`) ?? null;
          let rank: number | null = null;
          if (own && board.top.length >= LEADERBOARD_TOP_LIMIT) {
            rank = (await countPublicUsersAhead(mode, difficulty.key, own)) + 1;
          }
          return {
            mode,
            difficulty: difficulty.key,
            rank,
            totalRanked: board.totalRanked,
            total: own?.total ?? 0,
            wins: own?.wins ?? 0,
            winRate: own?.winRate ?? 0,
            avgGuesses: own?.avgGuesses ?? null,
          };
        }

        const publicTop = topIndex >= 0 ? board.top.filter((entry) => entry.id !== id) : board.top;
        const publicTotalRanked = topIndex >= 0 ? Math.max(0, board.totalRanked - 1) : board.totalRanked;
        const own = ownStats.get(`${mode}:${difficulty.key}`) ?? null;
        let rank: number | null = null;
        if (own) {
          if (board.top.length < LEADERBOARD_TOP_LIMIT) {
            let ahead = 0;
            for (const entry of publicTop) {
              if (compareLeaderboardEntries(entry, own) < 0) ahead += 1;
            }
            rank = ahead + 1;
          } else {
            rank = (await countPublicUsersAhead(mode, difficulty.key, own)) + 1;
          }
        }
        return {
          mode,
          difficulty: difficulty.key,
          rank,
          totalRanked: own ? publicTotalRanked + 1 : publicTotalRanked,
          total: own?.total ?? 0,
          wins: own?.wins ?? 0,
          winRate: own?.winRate ?? 0,
          avgGuesses: own?.avgGuesses ?? null,
        };
      })
    )
  );
  res.json({ leaderboardHidden, entries });
});

export const listGuests = asyncHandler(async (req, res) => {
    const parsed = req.query as unknown as z.infer<typeof userListQuerySchema>;
    const query = db('guest_accounts');
    if (parsed.search) query.whereILike('display_id', `%${parsed.search}%`);
    const countRow = await query.clone().count({ count: 'id' }).first();
    const total = Number(countRow?.count ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / parsed.pageSize));
    const page = Math.min(parsed.page, totalPages);
    const guests = await query.clone().orderBy('last_seen_at', 'desc').limit(parsed.pageSize).offset((page - 1) * parsed.pageSize);
    res.json({
      guests: guests.map((guest) => ({ id: Number(guest.id), displayId: guest.display_id, banned: Boolean(guest.banned_at), createdAt: guest.created_at, lastSeenAt: guest.last_seen_at })),
      total, page, pageSize: parsed.pageSize, totalPages,
    });
  });

export const getGuestStats = asyncHandler(async (req, res) => {
    const { id } = req.params as unknown as z.infer<typeof idParamsSchema>;
    const guest = await db('guest_accounts').where({ id }).first();
    if (!guest) throw new HttpError(404, 'USER_NOT_FOUND');
    res.json({ guest: { id, displayId: guest.display_id, banned: Boolean(guest.banned_at) }, stats: await getPlayerPerformance({ key: `g:${guest.guest_key}`, userId: null, name: guest.display_id }) });
  });

export const listGuestGames = asyncHandler(async (req, res) => {
  const { id } = req.params as unknown as z.infer<typeof idParamsSchema>;
  const parsed = req.query as unknown as z.infer<typeof userGameListQuerySchema>;
  const guest = await db('guest_accounts').where({ id }).first('guest_key', 'display_id');
  if (!guest) throw new HttpError(404, 'USER_NOT_FOUND');
  res.json(await listAccountGames({ kind: 'guest', guestKey: guest.guest_key, identityKey: `g:${guest.guest_key}` }, parsed));
});
