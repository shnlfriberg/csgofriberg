import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../../server/src/db/knex';
import { transaction } from '../../../server/src/db/transaction';
import { requireAuth, requireAdmin } from '../../../server/src/middleware/auth';
import {
  asyncHandler,
  getValidatedQuery,
  HttpError,
  validateBody,
  validateParams,
  validateQuery,
} from '../../../server/src/middleware/common';
import { requestOwner } from '../../../server/src/middleware/identity';
import { adminRateLimit, rateLimit, requestIdentity } from '../../../server/src/middleware/rateLimit';
import { buildCatalog, defaults, publish, readCatalog, type Options } from './catalog';
import { finishedReplay } from './games';
import { history, operations, statistics } from './stats';

export const chainStats = Router(),
  chainAdmin = Router();
chainStats.use((req, _res, next) => (req.query.variant === 'cs-chain' ? next() : next('router')));
chainStats.use(
  rateLimit({ name: 'chain-stats', limit: 120, windowSeconds: 60, key: requestIdentity, failClosed: true }),
);
chainStats.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
const filters = z.object({
  variant: z.literal('cs-chain'),
  scene: z.enum(['solo', 'friend', 'match']).optional(),
  page: z.coerce.number().int().min(1).max(500).default(1),
});
chainStats.get(
  '/me',
  validateQuery(filters),
  asyncHandler(async (req, res) => {
    const f = getValidatedQuery<z.infer<typeof filters>>(req);
    res.json(await statistics(requestOwner(req).key, f.scene));
  }),
);
chainStats.get(
  '/replays',
  validateQuery(filters),
  asyncHandler(async (req, res) => {
    const f = getValidatedQuery<z.infer<typeof filters>>(req);
    res.json(await history(requestOwner(req).key, f.scene, f.page));
  }),
);
chainStats.get(
  '/games/:id/replay',
  validateParams(z.object({ id: z.uuid() })),
  asyncHandler(async (req, res) => {
    res.json(await finishedReplay(req.params.id, requestOwner(req).key));
  }),
);
chainAdmin.use(requireAuth, requireAdmin, adminRateLimit('chain-admin'));
const optionsSchema = z.object({
  disabled: z.array(z.string().max(150)).max(300),
  decisions: z
    .array(
      z.object({
        person: z.string().max(200),
        field: z.enum(['champion', 'appearances']),
        playerId: z.number().int().positive(),
        note: z.string().trim().min(1).max(400),
      }),
    )
    .max(300),
});
const editSchema = z.object({ revision: z.number().int().nonnegative(), options: optionsSchema });
async function inspect(options?: Options) {
  return transaction(async (k) => {
    const ptr = await k('chain_catalog').where({ id: 1 }).first();
    if (!ptr) throw new HttpError(503, 'CHAIN_NO_TOPIC');
    const old = ptr.version ? await readCatalog(k, ptr.version) : null;
    const edition = await buildCatalog(k, options ?? old?.options ?? defaults);
    const previous = new Map(old?.topics.map((t) => [t.key, new Set(t.members)]));
    const people = new Set(edition.people.map((p) => p.key));
    return {
      ...ptr,
      ...edition,
      topics: edition.topics.map((t) => {
        const before = previous.get(t.key) ?? new Set(),
          now = new Set(t.members);
        return {
          ...t,
          added: t.members.filter((p) => !before.has(p)),
          removed: [...before].filter((p) => !now.has(p) && people.has(p)),
        };
      }),
      versions: await k('chain_publications').orderBy('revision', 'desc').limit(100),
    };
  });
}
chainAdmin.get(
  '/',
  asyncHandler(async (_req, res) => {
    res.json(await inspect());
  }),
);
chainAdmin.get(
  '/operations',
  asyncHandler(async (_req, res) => {
    res.json(await operations());
  }),
);
chainAdmin.post(
  '/preview',
  validateBody(editSchema),
  asyncHandler(async (req, res) => {
    res.json(await inspect(req.body.options));
  }),
);
chainAdmin.post(
  '/publish',
  validateBody(editSchema),
  asyncHandler(async (req, res) => {
    res.json({
      version: await transaction(async (k) =>
        publish(k, await buildCatalog(k, req.body.options), 'admin:' + req.user!.id, req.body.revision),
      ),
    });
  }),
);
chainAdmin.post(
  '/rollback',
  validateBody(z.object({ revision: z.number().int(), version: z.string().regex(/^[a-f0-9]{64}$/) })),
  asyncHandler(async (req, res) => {
    res.json({
      version: await transaction(async (k) =>
        publish(k, await readCatalog(k, req.body.version), 'admin:' + req.user!.id, req.body.revision),
      ),
    });
  }),
);
