import { Router, type Request } from 'express';
import { z } from 'zod';
import { db } from '../../../server/src/db/knex';
import {
  optionalAuth,
  userNameFromUsername,
} from '../../../server/src/middleware/auth';
import { asyncHandler, HttpError, validateBody, validateParams } from '../../../server/src/middleware/common';
import { rateLimit, requestIdentity } from '../../../server/src/middleware/rateLimit';
import { cached } from '../../../server/src/services/queryCache';
import {
  abandonGame,
  answerGame,
  ensureDaily,
  readGame,
  replay as locationReplay,
  startGame,
  submitDaily,
} from './games';
import { locationReplays, locationReplaysQuery, locationStatistics, locationStatsQuery } from './statistics';
import { dayWindow, DIFFICULTIES } from './rules';
import { catalogSnapshot } from './store';
import { answerSchema, difficultySchema } from './validation';
import { requestOwner } from './identity';
export { requestOwner } from './identity';
import { publicMaps } from './publicIdentity';
import { config } from '../../../server/src/config';

/** 图寻 daily. 单人 (random) runs on /api/game; statistics and replays on /api/stats. */
const dailyStartSchema = z.object({ mode: z.literal('daily'), difficulty: difficultySchema }).strict();
const gameIdParams = z.object({ id: z.string().uuid() });
const MIN_LEADERBOARD_DATE = '2024-01-01';
const gameRateLimit = rateLimit({
  name: 'location-game',
  limit: 120,
  windowSeconds: 60,
  key: requestIdentity,
  failClosed: true,
});

const router = Router();
router.use(optionalAuth);
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.get(
  '/maps',
  asyncHandler(async (_req, res) => {
    // Public map catalogue: a short private cache plus Express's ETag lets
    // repeated lobby visits revalidate with a 304 instead of a fresh body.
    res.set('Cache-Control', 'private, max-age=60');
    res.json(publicMaps((await catalogSnapshot()).maps));
  })
);
router.post(
  '/games',
  rateLimit({
    name: 'location-start',
    limit: 30,
    windowSeconds: 60,
    key: requestIdentity,
    failClosed: true,
  }),
  // 单人 (random) starts through the shared single-player API (/api/game).
  validateBody(dailyStartSchema),
  asyncHandler(async (req, res) =>
    res.json(await startGame(requestOwner(req), 'daily', req.body.difficulty))
  )
);
router.get(
  '/games/:id',
  gameRateLimit,
  validateParams(gameIdParams),
  asyncHandler(async (req, res) =>
    res.json(await readGame(req.params.id, requestOwner(req)))
  )
);
router.post(
  '/games/:id/answers',
  gameRateLimit,
  validateParams(gameIdParams),
  validateBody(answerSchema),
  asyncHandler(async (req, res) =>
    res.json(await answerGame(req.params.id, requestOwner(req), req.body))
  )
);
router.post(
  '/games/:id/abandon',
  gameRateLimit,
  validateParams(gameIdParams),
  asyncHandler(async (req, res) => {
    await abandonGame(req.params.id, requestOwner(req));
    res.json({ ok: true });
  })
);
router.post(
  '/games/:id/submit',
  gameRateLimit,
  validateParams(gameIdParams),
  asyncHandler(async (req, res) =>
    res.json(await submitDaily(req.params.id, requestOwner(req)))
  )
);
router.get(
  '/daily',
  rateLimit({
    name: 'location-daily',
    limit: 60,
    windowSeconds: 60,
    key: requestIdentity,
    failClosed: true,
  }),
  asyncHandler(async (req, res) => {
    const owner = requestOwner(req);
    const window = dayWindow();
    const attempts = await db('location_daily_attempts')
      .where({ identity_key: owner.key, date: window.date })
      .select('difficulty');
    const progress = await db('location_progress')
      .where({ identity_key: owner.key, date: window.date })
      .select('difficulty', 'status');
    let available = true;
    try {
      await ensureDaily();
    } catch (error) {
      if (
        error instanceof HttpError &&
        error.code === 'LOCATION_POOL_INSUFFICIENT'
      )
        available = false;
      else throw error;
    }
    res.json({
      ...window,
      serverNow: Date.now(),
      timeZone: 'Asia/Shanghai',
      available,
      difficulties: DIFFICULTIES.map((difficulty) => ({
        difficulty,
        status: attempts.some((row) => row.difficulty === difficulty)
          ? 'submitted'
          : progress.some(
                (row) =>
                  row.difficulty === difficulty &&
                  row.status !== 'abandoned'
              )
            ? 'playing'
            : 'not_started',
      })),
    });
  })
);
router.get(
  '/leaderboard',
  rateLimit({
    name: 'location-leaderboard',
    limit: 60,
    windowSeconds: 60,
    key: requestIdentity,
    failClosed: true,
  }),
  asyncHandler(async (req, res) => {
    if (!config.showLeaderboard)
      throw new HttpError(403, 'LEADERBOARD_DISABLED');
    const difficulty = difficultySchema
      .catch('normal')
      .parse(req.query.difficulty);
    const today = dayWindow().date;
    let date = today;
    if (req.query.date !== undefined && req.query.date !== '') {
      const parsedDate = z.iso.date().safeParse(req.query.date);
      if (!parsedDate.success || parsedDate.data < MIN_LEADERBOARD_DATE || parsedDate.data > today) {
        throw new HttpError(400, 'VALIDATION_FAILED');
      }
      date = parsedDate.data;
    }
    if (
      date === today &&
      !(await db('location_daily_attempts')
        .where({ identity_key: requestOwner(req).key, date, difficulty })
        .first())
    )
      throw new HttpError(409, 'LOCATION_INCOMPLETE');
    const ttl = date === today ? 45 : 3600;
    const cachedRows = await cached(`location:leaderboard:${date}:${difficulty}`, ttl, async () => {
      const rows = await db('location_results as r')
        .join('users as u', 'u.id', 'r.user_id')
        .where({
          'r.mode': 'daily',
          'r.date': date,
          'r.difficulty': difficulty,
          'u.leaderboard_hidden': false,
        })
        .whereNull('u.banned_at')
        .orderBy('r.score', 'desc')
        .orderBy('r.finished_at', 'asc')
        .orderBy('u.id', 'asc')
        .limit(100)
        .select('r.score', 'u.username', 'u.id');
      return rows.map((row) => ({
        name: userNameFromUsername(row.username),
        score: Number(row.score),
        rank: rows.findIndex((r) => Number(r.score) === Number(row.score)) + 1,
        userId: Number(row.id),
      }));
    }, { localTtlMs: 10_000, staleSeconds: date === today ? 180 : 3600 });
    res.json({
      date,
      difficulty,
      items: cachedRows.map(({ userId, ...item }) => ({
        ...item,
        me: req.user?.id === userId,
      })),
    });
  })
);
const locationSummaryQuery = locationStatsQuery.extend({ variant: z.literal('location') }).strict();
const locationReplayListQuery = locationReplaysQuery.extend({ variant: z.literal('location') }).strict();
const locationReplayParams = z.object({ id: z.string().regex(/^[\w-]{1,128}$/) });

export const locationStats = Router();
locationStats.use((req, _res, next) => (req.query.variant === 'location' ? next() : next('router')));
locationStats.get(
  '/me',
  rateLimit({ name: 'stats-entertainment', limit: 30, windowSeconds: 60, key: requestIdentity, failClosed: true }),
  asyncHandler(async (req, res) => {
    const owner = requestOwner(req);
    const parsed = locationSummaryQuery.safeParse(req.query);
    if (!parsed.success) throw new HttpError(400, 'VALIDATION_FAILED');
    res.json(await locationStatistics(owner.key, parsed.data.difficulties));
  }),
);
locationStats.get(
  '/replays',
  rateLimit({ name: 'stats-entertainment-replays', limit: 60, windowSeconds: 60, key: requestIdentity, failClosed: true }),
  asyncHandler(async (req, res) => {
    const owner = requestOwner(req);
    const parsed = locationReplayListQuery.safeParse(req.query);
    if (!parsed.success) throw new HttpError(400, 'VALIDATION_FAILED');
    res.json(await locationReplays(owner.key, parsed.data));
  }),
);
locationStats.get(
  '/games/:id/replay',
  rateLimit({ name: 'stats-entertainment-replay', limit: 60, windowSeconds: 60, key: requestIdentity, failClosed: true }),
  validateParams(locationReplayParams),
  asyncHandler(async (req, res) => {
    const owner = requestOwner(req);
    res.json(await locationReplay(req.params.id, owner));
  }),
);

export default router;
export { adminLocationRoutes } from './admin/routes';
