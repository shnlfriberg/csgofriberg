import { Router } from 'express';
import { z } from 'zod';
import { config } from '../../../server/src/config';
import { optionalAuth, requireAuth, requireAdmin } from '../../../server/src/middleware/auth';
import {
  asyncHandler,
  getValidatedQuery,
  HttpError,
  validateBody,
  validateParams,
  validateQuery,
} from '../../../server/src/middleware/common';
import { rateLimit, requestIdentity } from '../../../server/src/middleware/rateLimit';
import { requestOwner } from '../../../server/src/middleware/identity';
import { transaction } from '../../../server/src/db/transaction';
import { db } from '../../../server/src/db/knex';
import { createByteLruCache } from '../../../server/src/services/byteLruCache';
import { cached, invalidateCached, RUNTIME_CONFIG_MODES_CACHE_KEY } from '../../../server/src/services/queryCache';
import { storeThumbnail, checkReferences } from './media';
import { availability } from './features';
import { career } from './career';
import { adminEvents } from './adminEvents';
import { activeCatalogSummary, catalogInfo, changeCatalog, inspectPlayerManifest, mergeManifest } from './catalog';
import { difficulty, handSize, ruleVersion, submission } from './rules';
import { gameView, owned, start, submitIn, today } from './games';
import { dailyBoard, replay, replays, statistics } from './stats';

const id = z.object({ id: z.string().uuid() });
const mode = z.object({ mode: difficulty, hand: handSize.default(5) }).strict();
const queryHand = z.coerce.number().pipe(handSize);
const boardQuery = mode.extend({ hand: queryHand.default(5), day: z.iso.date().optional() });
const mediaCache = createByteLruCache({
  maxEntries: 500,
  maxBytes: 10 * 1024 * 1024,
  negativeTtlMs: 30_000,
});

export const timelineMedia = Router();
timelineMedia.get(
  '/:hash',
  rateLimit({ name: 'timeline-media', limit: 120, windowSeconds: 60, key: requestIdentity, failClosed: true }),
  validateParams(z.object({ hash: z.string().regex(/^[a-f0-9]{64}$/) })),
  asyncHandler(async (req, res) => {
    const hash = req.params.hash;
    const cachedBuf = mediaCache.get(hash);
    if (cachedBuf) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.type('image/webp').send(cachedBuf);
      return;
    }
    if (mediaCache.hasMissing(hash)) throw new HttpError(404, 'NOT_FOUND');
    const row = await db('timeline_media').where({ hash }).first('bytes');
    if (!row) {
      mediaCache.markMissing(hash);
      throw new HttpError(404, 'NOT_FOUND');
    }
    const buf = Buffer.from(row.bytes);
    mediaCache.set(hash, buf);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.type('image/webp').send(buf);
  }),
);

export const timelineRoutes = Router();
timelineRoutes.use(
  optionalAuth,
  rateLimit({
    name: 'timeline-daily',
    limit: 60,
    windowSeconds: 60,
    key: requestIdentity,
    failClosed: true,
  }),
);
timelineRoutes.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
const TIMELINE_INFO_CACHE_KEY = 'timeline:info:v1';
timelineRoutes.get(
  '/info',
  asyncHandler(async (_req, res) => {
    const info = await cached(
      TIMELINE_INFO_CACHE_KEY,
      10,
      async () => {
        const row = await db('timeline_catalog').where({ id: 1 }).first('version', 'entry_enabled', 'games_enabled');
        const { easy, normal, hard, historian, first, last, categories, availability: modes, availabilityByHand } =
          await activeCatalogSummary(db, row.version);
        return {
          entry: Boolean(row.entry_enabled),
          newGames: Boolean(row.games_enabled),
          rule: ruleVersion,
          availability: modes,
          availabilityByHand,
          total: historian,
          easy,
          normal,
          hard,
          historian,
          first,
          last,
          categories,
        };
      },
      { localTtlMs: 5_000, staleSeconds: 60 },
    );
    res.json(info);
  }),
);
timelineRoutes.get(
  '/career/:id',
  validateParams(z.object({ id: z.coerce.number().int().positive() })),
  asyncHandler(async (req, res) => {
    res.json(await career(requestOwner(req), Number(req.params.id)));
  }),
);
timelineRoutes.post(
  '/daily/start',
  validateBody(mode),
  asyncHandler(async (req, res) => {
    res.json(await start(requestOwner(req), req.body.mode, 'daily', req.body.hand));
  }),
);
timelineRoutes.get(
  '/daily/:id/state',
  validateParams(id),
  asyncHandler(async (req, res) => {
    res.json(gameView(await owned(req.params.id, requestOwner(req), 'daily')));
  }),
);
timelineRoutes.post(
  '/daily/:id/guess',
  validateParams(id),
  validateBody(submission),
  asyncHandler(async (req, res) => {
    res.json(
      await transaction((trx) => submitIn(trx, req.params.id, requestOwner(req), 'daily', req.body)),
    );
  }),
);
const MIN_DAILY_BOARD_DATE = '2024-01-01';
timelineRoutes.get(
  '/daily/board',
  validateQuery(boardQuery),
  asyncHandler(async (req, res) => {
    if (!config.showLeaderboard) throw new HttpError(404, 'FEATURE_DISABLED');
    const { day, mode, hand } = getValidatedQuery<z.infer<typeof boardQuery>>(req);
    const currentDay = today();
    const targetDay = day ?? currentDay;
    if (targetDay < MIN_DAILY_BOARD_DATE || targetDay > currentDay) {
      throw new HttpError(400, 'VALIDATION_FAILED');
    }
    res.json(await dailyBoard(targetDay, mode, hand));
  }),
);

export const timelineStats = Router();
timelineStats.use((req, _res, next) => (req.query.variant === 'timeline-sort' ? next() : next('router')));
timelineStats.use(
  rateLimit({
    name: 'timeline-stats',
    limit: 60,
    windowSeconds: 60,
    key: requestIdentity,
    failClosed: true,
  }),
);
timelineStats.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
const filters = z
  .object({
    variant: z.literal('timeline-sort'),
    mode: difficulty.optional(),
    hand: queryHand.optional(),
    scene: z.enum(['practice', 'daily', 'friend']).optional(),
  })
  .strict();
const replayFilters = filters.extend({ page: z.coerce.number().int().min(1).max(10000).default(1) });
timelineStats.get(
  '/me',
  validateQuery(filters),
  asyncHandler(async (req, res) => {
    res.json(await statistics(requestOwner(req).key, getValidatedQuery<z.infer<typeof filters>>(req)));
  }),
);
timelineStats.get(
  '/replays',
  validateQuery(replayFilters),
  asyncHandler(async (req, res) => {
    const query = getValidatedQuery<z.infer<typeof replayFilters>>(req);
    res.json(await replays(requestOwner(req).key, query, query.page));
  }),
);
timelineStats.get(
  '/games/:id/replay',
  validateParams(id),
  asyncHandler(async (req, res) => {
    res.json(await replay(requestOwner(req).key, req.params.id));
  }),
);

export const timelineAdmin = Router();
timelineAdmin.use(
  requireAuth,
  requireAdmin,
  rateLimit({
    name: 'timeline-admin',
    limit: 60,
    windowSeconds: 60,
    key: (req) => `admin:${req.user!.id}`,
    failClosed: true,
  }),
);
timelineAdmin.use('/events', adminEvents);
timelineAdmin.post(
  '/media',
  validateBody(z.object({ content: z.base64().min(4).max(2800000) })),
  asyncHandler(async (req, res) => {
    res.json(await storeThumbnail(req.body.content, 'admin:' + req.user!.id));
  }),
);
timelineAdmin.get(
  '/',
  asyncHandler(async (_req, res) => {
    res.json(await catalogInfo());
  }),
);
timelineAdmin.post(
  '/settings',
  validateBody(
    z.object({ entry: z.boolean(), newGames: z.boolean(), revision: z.number().int().positive() }),
  ),
  asyncHandler(async (req, res) => {
    const updated = await db('timeline_catalog')
      .where({ id: 1, revision: req.body.revision })
      .update({
        entry_enabled: req.body.entry,
        games_enabled: req.body.newGames,
        revision: req.body.revision + 1,
      });
    if (!updated) throw new HttpError(409, 'STALE_ROUND');
    await invalidateCached(TIMELINE_INFO_CACHE_KEY, RUNTIME_CONFIG_MODES_CACHE_KEY);
    res.json(await availability());
  }),
);
timelineAdmin.get(
  '/export/:version',
  validateParams(z.object({ version: z.string().regex(/^[a-f0-9]{64}$/) })),
  asyncHandler(async (req, res) => {
    const row = await db('timeline_releases').where({ version: req.params.version }).first('payload');
    if (!row) throw new HttpError(404, 'NOT_FOUND');
    res.type('json').send(row.payload);
  }),
);
timelineAdmin.post(
  '/import',
  validateBody(
    z
      .object({
        manifest: z.unknown(),
        publish: z.boolean(),
        revision: z.number().int().positive(),
        importMode: z.enum(['replace', 'merge']).default('replace'),
      })
      .strict(),
  ),
  asyncHandler(async (req, res) => {
    const current = await db('timeline_catalog').where({ id: 1 }).first('version', 'revision');
    if (Number(current.revision) !== req.body.revision) throw new HttpError(409, 'STALE_ROUND');
    const previous = await db('timeline_releases').where({ version: current.version }).first('payload');
    const previousCards = JSON.parse(previous.payload).cards;
    const entry = await inspectPlayerManifest(db,
      req.body.importMode === 'merge' ? mergeManifest(previousCards, req.body.manifest) : req.body.manifest,
    );
    const importedCards = JSON.parse(entry.payload).cards;
    await checkReferences(importedCards);
    const version = entry.version;
    const old = new Map<string, string>(
      previousCards.map((c: { id: string }) => [c.id, JSON.stringify(c)]),
    );
    let added = 0,
      changed = 0;
    for (const c of importedCards) {
      if (!old.has(c.id)) added++;
      else if (old.get(c.id) !== JSON.stringify(c)) changed++;
      old.delete(c.id);
    }
    if (req.body.publish) {
      await changeCatalog(version, req.body.revision, 'admin:' + req.user!.id, entry);
      await invalidateCached(TIMELINE_INFO_CACHE_KEY);
    }
    res.json({ version, ...entry.summary, added, changed, removed: old.size });
  }),
);
timelineAdmin.post(
  '/activate',
  validateBody(
    z
      .object({ version: z.string().regex(/^[0-9a-f]{64}$/), revision: z.number().int().positive() })
      .strict(),
  ),
  asyncHandler(async (req, res) => {
    const result = await changeCatalog(req.body.version, req.body.revision, 'admin:' + req.user!.id);
    await invalidateCached(TIMELINE_INFO_CACHE_KEY);
    res.json(result);
  }),
);
