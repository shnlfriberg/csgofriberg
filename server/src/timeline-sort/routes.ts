import { Router } from 'express';
import { z } from 'zod';
import { optionalAuth, requireAuth, requireAdmin } from '../middleware/auth';
import { asyncHandler, HttpError, validateBody, validateParams, validateQuery } from '../middleware/common';
import { rateLimit, requestIdentity } from '../middleware/rateLimit';
import { requestOwner } from '../location/identity';
import { transaction } from '../card-link/transaction';
import { db } from '../db/knex';
import { cached, invalidateCached } from '../services/queryCache';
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
const MEDIA_MAX_ENTRIES = 500;
const MEDIA_MAX_BYTES = 10 * 1024 * 1024;
const mediaCache = new Map<string, Buffer>();
let mediaCacheBytes = 0;
const mediaMissing = new Map<string, number>();
function getMediaCache(key: string) {
  const hit = mediaCache.get(key);
  if (!hit) return undefined;
  mediaCache.delete(key);
  mediaCache.set(key, hit);
  return hit;
}
function setMediaCache(key: string, buf: Buffer) {
  if (buf.byteLength > MEDIA_MAX_BYTES) return;
  const prev = mediaCache.get(key);
  if (prev) {
    mediaCache.delete(key);
    mediaCacheBytes -= prev.byteLength;
  }
  mediaCache.set(key, buf);
  mediaCacheBytes += buf.byteLength;
  while (mediaCache.size > MEDIA_MAX_ENTRIES || mediaCacheBytes > MEDIA_MAX_BYTES) {
    const oldestKey = mediaCache.keys().next().value!;
    const oldest = mediaCache.get(oldestKey)!;
    mediaCache.delete(oldestKey);
    mediaCacheBytes -= oldest.byteLength;
  }
}

export const timelineMedia = Router();
timelineMedia.get(
  '/:hash',
  rateLimit({ name: 'timeline-media', limit: 120, windowSeconds: 60, key: requestIdentity, failClosed: true }),
  validateParams(z.object({ hash: z.string().regex(/^[a-f0-9]{64}$/) })),
  asyncHandler(async (req, res) => {
    const hash = req.params.hash;
    const cachedBuf = getMediaCache(hash);
    if (cachedBuf) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.type('image/webp').send(cachedBuf);
      return;
    }
    const missUntil = mediaMissing.get(hash);
    if (missUntil && missUntil > Date.now()) throw new HttpError(404, 'NOT_FOUND');
    if (missUntil) mediaMissing.delete(hash);
    const row = await db('timeline_media').where({ hash }).first('bytes');
    if (!row) {
      mediaMissing.delete(hash);
      mediaMissing.set(hash, Date.now() + 30_000);
      while (mediaMissing.size > MEDIA_MAX_ENTRIES) mediaMissing.delete(mediaMissing.keys().next().value!);
      throw new HttpError(404, 'NOT_FOUND');
    }
    const buf = Buffer.from(row.bytes);
    setMediaCache(hash, buf);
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
timelineRoutes.get(
  '/daily/board',
  validateQuery(boardQuery),
  asyncHandler(async (req, res) => {
    const { day, mode, hand } = boardQuery.parse(req.query);
    res.json(await dailyBoard(day ?? today(), mode, hand));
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
    res.json(await statistics(requestOwner(req).key, filters.parse(req.query)));
  }),
);
timelineStats.get(
  '/replays',
  validateQuery(replayFilters),
  asyncHandler(async (req, res) => {
    const query = replayFilters.parse(req.query);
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
    await invalidateCached(TIMELINE_INFO_CACHE_KEY);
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
