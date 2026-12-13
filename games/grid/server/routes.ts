import { Router } from 'express';
import { z } from 'zod';
import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { optionalAuth, requireAdmin, requireAuth } from '../../../server/src/middleware/auth';
import { asyncHandler, validateBody, validateParams, validateQuery, HttpError } from '../../../server/src/middleware/common';
import { adminRateLimit, rateLimit, requestIdentity } from '../../../server/src/middleware/rateLimit';
import { requestOwner } from '../../../server/src/middleware/identity';
import { db } from '../../../server/src/db/knex';
import { lockRow, transaction } from '../../../server/src/db/transaction';
import { cached } from '../../../server/src/services/queryCache';
import { getGridMedia, setGridMedia } from '../../../server/src/services/gridMediaCache';
import { activateEdition, change, editionSchema, readEdition, buildRoster } from './catalog';
import { directory } from './directory';
import { databaseRoutes } from './database';
import { difficultySchema, archive, dailyDistribution, detail, gridSolo, modeSchema } from './games';
import { replayPage, statistics } from './stats';
import { dayAt, generate } from './rules';

export const gridRoutes = Router(),
  gridAdmin = Router(),
  gridStats = Router(),
  gridMedia = Router();
const id = z.object({ id: z.uuid() }),
  date = z.object({ day: z.iso.date() }),
  index = z.coerce.number().int().min(0).max(8);
function level(value: unknown) {
  const parsed = difficultySchema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, 'VALIDATION_FAILED');
  return parsed.data;
}
const hash = z.string().regex(/^[a-f0-9]{64}$/);
gridMedia.get(
  '/:hash',
  rateLimit({ name: 'grid-media', limit: 120, windowSeconds: 60, key: requestIdentity, failClosed: true }),
  validateParams(z.object({ hash })),
  asyncHandler(async (req, res) => {
    const cachedBuf = getGridMedia(req.params.hash);
    if (cachedBuf) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.type('image/webp').send(cachedBuf);
      return;
    }
    const row = await db('grid_media').where({ hash: req.params.hash }).first('bytes');
    if (!row) throw new HttpError(404, 'NOT_FOUND');
    const buf = Buffer.from(row.bytes);
    setGridMedia(req.params.hash, buf);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.type('image/webp').send(buf);
  }),
);
gridRoutes.use(
  optionalAuth,
  rateLimit({ name: 'grid-read', limit: 100, windowSeconds: 60, key: requestIdentity, failClosed: true }),
);
gridRoutes.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
gridRoutes.get(
  '/days',
  asyncHandler(async (req, res) => {
    const today = dayAt();
    const difficulty = level(req.query.difficulty);
    const days = await cached(`grid:days:${today}:${difficulty}`, 60, async () => {
      const rows = await db('grid_puzzles')
        .where({ difficulty })
        .whereBetween('day', [dayAt(Date.now() - 6 * 86400000), today])
        .orderBy('day', 'desc')
        .select('day');
      return rows.map((r) => r.day);
    });
    res.json({ today, days });
  }),
);
gridRoutes.get(
  '/archive/:day',
  validateParams(date),
  asyncHandler(async (req, res) => {
    res.json(await archive(req.params.day, requestOwner(req).key, level(req.query.difficulty)));
  }),
);
gridRoutes.get(
  '/archive/:day/cells/:cell',
  validateParams(date.extend({ cell: index })),
  asyncHandler(async (req, res) => {
    res.json(
      await detail(requestOwner(req).key, Number(req.params.cell), {
        day: req.params.day,
        difficulty: level(req.query.difficulty),
      }),
    );
  }),
);
gridRoutes.get(
  '/games/:id/cells/:cell',
  validateParams(id.extend({ cell: index })),
  asyncHandler(async (req, res) => {
    res.json(await detail(requestOwner(req).key, Number(req.params.cell), { id: req.params.id }));
  }),
);
gridRoutes.get(
  '/distribution/:day',
  validateParams(date),
  asyncHandler(async (req, res) => {
    const day = req.params.day;
    if (day > dayAt() || day < dayAt(Date.now() - 6 * 86400000)) throw new HttpError(404, 'NOT_FOUND');
    const { scores, total } = await dailyDistribution(day, level(req.query.difficulty));
    res.json({ scores, total });
  }),
);
gridStats.use((req, _res, next) => (req.query.variant === 'grid' ? next() : next('router')));
gridStats.use(
  rateLimit({ name: 'grid-stats', limit: 100, windowSeconds: 60, key: requestIdentity, failClosed: true }),
);
gridStats.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
const statsFilters = z.object({
  variant: z.literal('grid'),
  difficulty: z.enum(['all', 'beginner', 'normal']).default('normal'),
  mode: modeSchema.optional(),
});
const replayFilters = statsFilters.extend({ page: z.coerce.number().int().min(1).max(500).default(1) });
gridStats.get(
  '/me',
  validateQuery(statsFilters),
  asyncHandler(async (req, res) => {
    const { difficulty, mode } = req.query as unknown as z.infer<typeof statsFilters>;
    res.json(await statistics(requestOwner(req).key, difficulty, mode));
  }),
);
gridStats.get(
  '/replays',
  validateQuery(replayFilters),
  asyncHandler(async (req, res) => {
    const { difficulty, mode, page } = req.query as unknown as z.infer<typeof replayFilters>;
    const result = await replayPage(requestOwner(req).key, difficulty, mode, page);
    res.setHeader('X-Has-Next', String(result.hasNext));
    res.append('Access-Control-Expose-Headers', 'X-Has-Next');
    res.json(result.items);
  }),
);
gridStats.get(
  '/games/:id/replay',
  validateParams(id),
  asyncHandler(async (req, res) => {
    const owner = requestOwner(req);
    const data = await gridSolo.state(
      { owner: { ...owner, guestKey: req.guestKey ?? null }, header: () => undefined },
      req.params.id,
    );
    if (!('finished' in data && data.finished)) throw new HttpError(409, 'GAME_NOT_FINISHED');
    res.json(data);
  }),
);
gridAdmin.use(requireAuth, requireAdmin, adminRateLimit('grid-admin'));
gridAdmin.use('/database', databaseRoutes);
gridAdmin.get(
  '/',
  asyncHandler(async (_req, res) => {
    const ptr = await db('grid_catalog').where({ id: 1 }).first();
    const [edition, versions, history, blocked] = await Promise.all([
      readEdition(db, ptr.version),
      db('grid_editions').orderBy('created_at', 'desc').limit(100).select('version', 'created_at', 'actor'),
      db('grid_catalog_history').orderBy('revision', 'desc').limit(100),
      db('players').where({is_enabled:false}).pluck('id'),
    ]);
    const players = await directory(db,edition.records);
    const rosters = {
      beginner: players.filter(p=>p.is_enabled && p.difficulties.includes('beginner')).map(p=>p.id),
      normal: players.filter(p=>p.is_enabled && p.difficulties.includes('normal')).map(p=>p.id),
    };
    res.json({ ...ptr, edition, players, versions, history, rosters, blocked });
  }),
);
gridAdmin.post(
  '/import',
  validateBody(
    z.object({
      edition: editionSchema,
      revision: z.number().int().nonnegative(),
      manual: z.boolean().default(false),
      publish: z.boolean(),
      difficulty: difficultySchema,
    }),
  ),
  asyncHandler(async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    const { edition, revision, manual, publish } = req.body;
    res.json(
      await transaction((k) =>
        change(k, edition, revision, manual, publish, 'admin:' + req.user!.id, req.body.difficulty),
      ),
    );
  }),
);
gridAdmin.post(
  '/activate',
  validateBody(z.object({ revision: z.number().int(), version: hash })),
  asyncHandler(async (req, res) => {
    await transaction(async (k) => {
      const ptr = await lockRow(k, 'grid_catalog', { id: 1 });
      if (ptr.revision !== req.body.revision) throw new HttpError(409, 'STALE_ROUND');
      const e = await readEdition(k, req.body.version);
      generate((await buildRoster(k, e)).pool, req.body.version);
      if (req.body.version !== ptr.version)
        await activateEdition(k, req.body.version, ptr.revision + 1, 'admin:' + req.user!.id);
    });
    res.json({ ok: true });
  }),
);
gridAdmin.post(
  '/media',
  validateBody(z.object({ content: z.base64().min(4).max(2700000) })),
  asyncHandler(async (req, res) => {
    const raw = Buffer.from(req.body.content, 'base64');
    let bytes: Buffer;
    try {
      const image = sharp(raw, { limitInputPixels: 12000000, animated: false });
      const meta = await image.metadata();
      if (!meta.format || !['jpeg', 'png', 'webp'].includes(meta.format)) {
        throw new HttpError(400, 'VALIDATION_FAILED');
      }
      bytes = await image
        .resize({ width: 240, height: 240, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 85 })
        .toBuffer();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, 'VALIDATION_FAILED');
    }
    const hash = createHash('sha256').update(bytes).digest('hex');
    await db('grid_media').insert({ hash, bytes }).onConflict('hash').ignore();
    res.json({ hash });
  }),
);
