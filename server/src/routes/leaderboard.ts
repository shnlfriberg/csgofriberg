import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, HttpError, validateQuery } from '../middleware/common';
import { rateLimit } from '../middleware/rateLimit';
import { config } from '../config';
import { optionalAuth, userNameFromUsername } from '../middleware/auth';
import { isDifficultyAvailable } from '../services/playerCache';
import {
  getPublicUserLeaderboardRank,
  LEADERBOARD_TOP_LIMIT,
  loadTopLeaderboard,
} from '../services/leaderboardCache';

const router = Router();
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.vary('Cookie');
  next();
});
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
    const board = await loadTopLeaderboard(mode, difficulty);

    let currentRank: number | null = null;
    if (req.user) {
      const currentIndex = board.top.findIndex((row) => row.id === req.user!.id);
      if (currentIndex >= 0) {
        currentRank = currentIndex + 1;
      } else if (board.top.length >= LEADERBOARD_TOP_LIMIT) {
        currentRank = await getPublicUserLeaderboardRank(mode, difficulty, req.user.id);
      }
    }
    res.json({
      mode,
      difficulty,
      countMetric: mode === 'turtle-soup' ? 'attempts' : 'guesses',
      items: board.top.slice(0, 50),
      currentUser: req.user
        ? {
            displayId: userNameFromUsername(req.user.username),
            rank: currentRank,
          }
        : null,
    });
  })
);

export default router;
