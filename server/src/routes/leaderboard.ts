import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/knex';
import { asyncHandler, HttpError, validateQuery } from '../middleware/common';
import { cached } from '../services/queryCache';
import { rateLimit } from '../middleware/rateLimit';
import { config } from '../config';
import { optionalAuth, userNameFromUsername } from '../middleware/auth';
import { isDifficultyAvailable } from '../services/playerCache';
import { leaderboardCacheKey } from '../services/leaderboardCache';

const router = Router();
router.use(optionalAuth);
const difficultyKeySchema = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
const leaderboardQuery = z.object({
  mode: z.enum(['single', 'multi', 'turtle-soup']).default('single'),
  difficulty: difficultyKeySchema.default('beginner'),
});

/** 排行榜: 单人和多人均按难度分组，再按胜场排序。 */
router.get(
  '/',
  rateLimit({ name: 'leaderboard', limit: 20, windowSeconds: 60, failClosed: true }),
  validateQuery(leaderboardQuery),
  asyncHandler(async (req, res) => {
    if (!config.showLeaderboard) throw new HttpError(404, 'FEATURE_DISABLED');
    const { mode, difficulty } = req.query as unknown as z.infer<typeof leaderboardQuery>;
    if (!isDifficultyAvailable(difficulty)) {
      throw new HttpError(400, 'DIFFICULTY_UNAVAILABLE');
    }
    const board = await cached(leaderboardCacheKey(mode, difficulty), 60, async () => {
      const rows = mode === 'multi'
        ? await db('match_records as m')
          .join('match_players as mp', 'mp.match_id', 'm.id')
          .join('users as u', 'u.id', 'mp.user_id')
          .where('u.leaderboard_hidden', false)
          .where('m.db_type', difficulty)
          .where('m.game_mode', 'classic')
          .groupBy('u.id', 'u.username')
          .select('u.id', 'u.username')
          .count({ total: '*' })
          .sum({ wins: db.raw("case when mp.is_winner then 1 else 0 end") })
        : await db('games as g')
          .join('users as u', 'u.id', 'g.user_id')
          .where('u.leaderboard_hidden', false)
          .where('g.mode', difficulty)
          .where('g.variant', mode === 'turtle-soup' ? 'turtle-soup' : 'classic')
          .whereNot('g.status', 'playing')
          .groupBy('u.id', 'u.username')
          .select('u.id', 'u.username')
          .count({ total: '*' })
          .sum({ wins: db.raw("case when g.status = 'won' then 1 else 0 end") })
          .avg({
            avgGuesses: db.raw("case when g.status = 'won' then ? else null end", [mode === 'turtle-soup' ? db.raw('coalesce(??, 0) + ??', ['g.question_count', 'g.guess_count']) : db.ref('g.guess_count')]),
          });

      return (rows as any[])
        .map((row) => ({
          id: Number(row.id),
          displayId: userNameFromUsername(row.username),
          total: Number(row.total),
          wins: Number(row.wins ?? 0),
          winRate: Number(row.total) ? Number(row.wins ?? 0) / Number(row.total) : 0,
          avgGuesses: mode === 'multi' || row.avgGuesses == null ? null : Number(row.avgGuesses),
        }))
        .sort((a, b) => b.wins - a.wins || b.winRate - a.winRate || b.total - a.total || a.id - b.id);
    }, { localTtlMs: 10_000, staleSeconds: 300 });

    const currentIndex = req.user
      ? board.findIndex((row) => row.id === req.user!.id)
      : -1;
    res.json({
      mode,
      difficulty,
      countMetric: mode === 'turtle-soup' ? 'attempts' : 'guesses',
      items: board.slice(0, 50),
      currentUser: req.user
        ? {
            displayId: userNameFromUsername(req.user.username),
            rank: currentIndex >= 0 ? currentIndex + 1 : null,
          }
        : null,
    });
  })
);

export default router;
