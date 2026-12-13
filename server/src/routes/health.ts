import { Router } from 'express';
import { config } from '../config';
import { db } from '../db/knex';
import { authenticateCookie, hasAuthSessionCookie } from '../middleware/auth';
import { asyncHandler } from '../middleware/common';
import { rateLimit } from '../middleware/rateLimit';
import { isRedisAvailable, redis } from '../redis';
import { getRuntimeSnapshot } from '../services/runtimeMonitor';
import buildInfo from '../generated/buildInfo.json';

const router = Router();
router.use(rateLimit({ name: 'health', limit: 120, windowSeconds: 60, failClosed: false }));
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

const publicBuildInfo = {
  version: buildInfo.version,
  builtAt: buildInfo.builtAt,
  source: buildInfo.source,
  releaseTag: buildInfo.releaseTag,
};

router.get('/', asyncHandler(async (req, res) => {
  const isAdmin = hasAuthSessionCookie(req.headers.cookie)
    ? (await authenticateCookie(req.headers.cookie).catch(() => null))?.role === 'admin'
    : false;
  res.json({
    ok: true,
    version: isAdmin ? buildInfo : publicBuildInfo,
    redis: isRedisAvailable() ? 'up' : 'degraded',
    features: { leaderboard: config.showLeaderboard },
    ...(isAdmin ? { runtime: getRuntimeSnapshot() } : {}),
  });
}));

router.get('/live', (_req, res) => {
  res.json({ ok: true });
});

router.get('/ready', asyncHandler(async (_req, res) => {
  let dbOk = true;
  try {
    await db.raw('select 1');
  } catch {
    dbOk = false;
  }

  let redisStatus: 'up' | 'degraded' | 'down' = 'degraded';
  let redisOk = !config.redisRequired;
  const client = redis();
  if (client) {
    try {
      await client.ping();
      redisStatus = 'up';
      redisOk = true;
    } catch {
      redisStatus = config.redisRequired ? 'down' : 'degraded';
      redisOk = !config.redisRequired;
    }
  } else if (config.redisRequired) {
    redisStatus = 'down';
    redisOk = false;
  }

  const ok = dbOk && redisOk;
  res.status(ok ? 200 : 503).json({
    ok,
    db: dbOk ? 'up' : 'down',
    redis: redisStatus,
  });
}));

export default router;
