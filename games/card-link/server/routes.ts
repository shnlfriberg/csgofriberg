import { reviewPreview } from "./reviewPreview";
import { careerFileSchema, importCareerFile } from './careerFiles';
import { cachedCardDirectory } from './directory';
import { dailyLeaderboard } from "./leaderboard";
import { config } from "../../../server/src/config";
import { identityKeys, matchOwner } from "./claims";
import { queueBuild } from "./buildJobs";
import { Router, type Request } from "express";
import { z } from "zod";
import {
  optionalAuth,
  requireAuth,
  requireAdmin,
  userNameFromUsername,
} from "../../../server/src/middleware/auth";
import {
  asyncHandler,
  getValidatedQuery,
  HttpError,
  validateBody,
  validateParams,
  validateQuery,
} from "../../../server/src/middleware/common";
import { adminRateLimit, rateLimit, requestIdentity } from "../../../server/src/middleware/rateLimit";
import { db } from "../../../server/src/db/knex";
import { cached } from "../../../server/src/services/queryCache";
import {
  createMatch,
  readView,
  commandMatch,
  controlMatch,
  joinMatch,
  getMatch,
  today,
} from "./matches";
import { createMatchSchema, commandSchema, requestId, variantSchema } from "./validation";
import { queueMatch, cancelQueue, heartbeatQueue, QUEUE_LEASE_MS } from "./matchmaking";
import { activeReservation } from './reservations';
import {
  careerSubmissionSchema,
  careerSchema,
  exportCareers,
  approveCareerBatch,
  submitCareer,
  reviewCareer,
} from "./careers";
import { loadGraph, publishGraph, rollbackGraph } from "./graphs";
import { cachedCardConfig, configureScenes } from './operations';
import { metricsSnapshot } from './metrics';
import { requestOwner } from "../../../server/src/middleware/identity";
import { cardReplayDetail, cardReplays, cardStats } from "./stats";
import type { Owner } from "./types";
import { notifyMatch } from "./socket";
export function ownerOf(req: Request): Owner {
  if (req.user)
    return {
      key: `u:${req.user.id}`,
      userId: req.user.id,
      name: userNameFromUsername(req.user.username),
    };
  if (!req.guestKey) throw new HttpError(401, "IDENTITY_REQUIRED");
  return {
    key: `g:${req.guestKey}`,
    userId: null,
    name: req.guestName ?? "Guest",
  };
}
const router = Router();
const pageQuery = z.object({
  page: z.coerce.number().int().min(0).max(500).default(0),
  status: z.enum(['pending', 'conflict']).optional(),
}).strict();
const idParams = z.object({ id: z.uuid() });
const createLimiter = rateLimit({
  name: "card-create",
  limit: 6,
  windowSeconds: 60,
  key: requestIdentity,
  failClosed: true,
});
const leaderboardQuery = z.object({ variant: variantSchema.default('unlimited') }).strict();
const MIN_DAILY_LEADERBOARD_DATE = '2024-01-01';
const dailyLeaderboardQuery = leaderboardQuery.extend({ day: z.iso.date().optional() });
router.use(optionalAuth);
router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
router.use(
  rateLimit({
    name: "card-api",
    limit: 180,
    windowSeconds: 60,
    key: requestIdentity,
  }),
);
router.get(
  "/config",
  asyncHandler(async (_req, res) => {
    // Short private cache: scene switches still reach pages within 30 s.
    res.set("Cache-Control", "private, max-age=30");
    res.json(await cachedCardConfig());
  }),
);
router.post(
  "/matches",
  createLimiter,
  validateBody(createMatchSchema),
  asyncHandler(async (req, res) => {
    const { scene, variant, difficulty, duration, requestId } = req.body;
    res.json(
      await createMatch(
        ownerOf(req),
        scene,
        variant,
        difficulty,
        duration,
        requestId,
      ),
    );
  }),
);
router.get(
  "/active",
  asyncHandler(async (req, res) => {
    const me = ownerOf(req),
      keys = await identityKeys(me);
    await db("card_queue")
      .where({ identity_key: me.key })
      .where("queued_at", "<", Date.now() - 120000)
      .delete();
    const reserved = await activeReservation(db, keys);
    const queuedRow = await db('card_queue').where({ identity_key: me.key }).first();
    const queue = queuedRow && JSON.parse(queuedRow.payload);
    const queued = !!queue?.heartbeatAt && queue.heartbeatAt > Date.now() - QUEUE_LEASE_MS;
    res.json({
      id: reserved?.match_id ?? null,
      queued,
      ticket: queued ? queue.ticket : null,
    });
  }),
);
router.get(
  "/matches/:id",
  validateParams(idParams),
  asyncHandler(async (req, res) =>
    res.json(await readView(req.params.id, ownerOf(req))),
  ),
);
router.get(
  "/matches/:id/directory",
  validateParams(idParams),
  asyncHandler(async (req, res) => {
    // Membership only (indexed seat lookup); the directory itself is the same
    // for every member of a graph version and variant, so it is cached.
    const owner = await matchOwner(req.params.id, ownerOf(req));
    const seat = await db("card_seats").where({ match_id: req.params.id, identity_key: owner.key }).first("identity_key");
    if (!seat) throw new HttpError(403, "FORBIDDEN");
    const m = await getMatch(req.params.id);
    const entry = await cachedCardDirectory(m.questions[0].graphVersion, m.variant);
    // Revalidated with Express's ETag (304 without a body when unchanged).
    res.set("Cache-Control", "private, max-age=300");
    res.type("application/json").send(entry.body);
  }),
);
router.post(
  "/matches/:id/commands",
  validateParams(idParams),
  validateBody(commandSchema),
  asyncHandler(async (req, res) => {
    const result = await commandMatch(req.params.id, ownerOf(req), req.body);
    res.json(result);
    void notifyMatch(req.params.id).catch(() => undefined);
  }),
);
router.post(
  "/matches/:id/control",
  validateParams(idParams),
  validateBody(
    z
      .object({ action: z.enum(["ready", "start", "leave"]), requestId })
      .strict(),
  ),
  asyncHandler(async (req, res) => {
    res.json(
      await controlMatch(
        req.params.id,
        ownerOf(req),
        req.body.action,
        req.body.requestId,
      ),
    );
    void notifyMatch(req.params.id).catch(() => undefined);
  }),
);
router.post(
  "/join",
  validateBody(z.object({ code: z.string().regex(/^[A-F0-9]{8}$/) }).strict()),
  asyncHandler(async (req, res) => {
    const result = await joinMatch(req.body.code, ownerOf(req));
    res.json(result);
    void notifyMatch(result.id).catch(() => undefined);
  }),
);
router.post(
  "/queue",
  validateBody(z.object({ variant: variantSchema }).strict()),
  asyncHandler(async (req, res) =>
    res.json(await queueMatch(ownerOf(req), req.body.variant)),
  ),
);
router.delete(
  "/queue",
  validateBody(z.object({ ticket: requestId.optional() }).strict()),
  asyncHandler(async (req, res) => res.json(await cancelQueue(ownerOf(req), req.body.ticket))),
);
router.post('/queue/heartbeat', validateBody(z.object({ ticket: requestId }).strict()),
  asyncHandler(async (req, res) => res.json(await heartbeatQueue(ownerOf(req), req.body.ticket))));
router.get(
  "/leaderboard",
  validateQuery(leaderboardQuery),
  asyncHandler(async (req, res) => {
    if (!config.showLeaderboard) throw new HttpError(404, "FEATURE_DISABLED");
    const { variant } = getValidatedQuery<z.infer<typeof leaderboardQuery>>(req);
    const list = await cached(`card:leaderboard:v1:${variant}`, 45, async () => {
      const rows = await db("card_ratings as r")
        .join("users as u", "u.id", "r.user_id")
        .where({ "r.variant": variant, "u.leaderboard_hidden": false })
        .whereNull("u.banned_at")
        .orderBy("r.rating", "desc")
        .limit(100)
        .select("u.username", "r.rating");
      return rows.map((r) => ({
        username: userNameFromUsername(r.username),
        rating: r.rating,
      }));
    }, { localTtlMs: 10_000, staleSeconds: 300 });
    res.json(list);
  }),
);
router.get(
  "/daily-leaderboard",
  validateQuery(dailyLeaderboardQuery),
  asyncHandler(async (req, res) => {
    if (!config.showLeaderboard) throw new HttpError(404, "FEATURE_DISABLED");
    const query = getValidatedQuery<z.infer<typeof dailyLeaderboardQuery>>(req);
    const variant = query.variant;
    const currentDay = today();
    const day = query.day ?? currentDay;
    if (day < MIN_DAILY_LEADERBOARD_DATE || day > currentDay) {
      throw new HttpError(400, "VALIDATION_FAILED");
    }
    res.json(await cached(`card:daily-lb:v1:${variant}:${day}`, 45, () => dailyLeaderboard(variant, day), {
      localTtlMs: 10_000,
      staleSeconds: day === currentDay ? 180 : 3600,
    }));
  }),
);
export default router;
export const adminCardRoutes = Router();
adminCardRoutes.use(requireAuth, requireAdmin, adminRateLimit('card-admin'));
adminCardRoutes.get('/careers/export', asyncHandler(async (_req, res) => {
  const players = await exportCareers();
  res.attachment('card-link-careers.json').json(players.map(({ playerId, nickname, revision, career }) =>
    ({ playerId, nickname, career_revision: revision, career })));
}));
adminCardRoutes.post('/careers/import', validateBody(careerFileSchema), asyncHandler(async (req, res) =>
  res.json(await importCareerFile(req.body, req.user!.id))));
adminCardRoutes.get(
  "/careers",
  asyncHandler(async (_req, res) => res.json(await exportCareers())),
);
adminCardRoutes.post(
  "/careers",
  validateBody(careerSubmissionSchema.extend({ requestId })),
  asyncHandler(async (req, res) => {
    const { requestId, ...input } = req.body;
    res.json(await submitCareer(input, `admin:${req.user!.id}`, requestId));
  }),
);
adminCardRoutes.get(
  "/reviews",
  validateQuery(pageQuery),
  asyncHandler(async (req, res) => {
    let page = Number(req.query.page);
    const status = req.query.status;
    const rows = db("card_career_reviews").whereIn("status", ["pending", "conflict"]);
    if (typeof status === 'string') {
      rows.where({ status });
      const count = Number((await rows.clone().count({ total: '*' }).first())?.total ?? 0);
      page = Math.min(page, Math.max(0, Math.ceil(count / 50) - 1));
      res.set('X-Total-Count', String(count)).set('X-Review-Page', String(page));
    }
    const items = await rows.orderBy("created_at", "desc").orderBy("id").limit(50).offset(page * 50);
    for (const item of items) {
      try { if (careerSchema.safeParse(JSON.parse(item.payload)).success) continue; }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      item.invalidPayload = true;
    }
    res.json(items);
  }),
);
adminCardRoutes.get(
  "/reviews/:id/preview",
  validateParams(idParams),
  asyncHandler(async (req, res) =>
    res.json(await reviewPreview(req.params.id)),
  ),
);
adminCardRoutes.post('/reviews/approve-batch', validateBody(z.object({
  ids: z.array(z.string().uuid()).min(1).max(50),
}).strict()), asyncHandler(async (req, res) => res.json(await approveCareerBatch(req.body.ids, req.user!.id))));
adminCardRoutes.post(
  "/reviews/:id",
  validateParams(idParams),
  validateBody(z.object({ approve: z.boolean() }).strict()),
  asyncHandler(async (req, res) =>
    res.json(await reviewCareer(req.params.id, req.body.approve, req.user!.id)),
  ),
);
adminCardRoutes.post(
  "/build",
  asyncHandler(async (_req, res) => res.json(await queueBuild())),
);
adminCardRoutes.get(
  "/graphs",
  asyncHandler(async (_req, res) =>
    res.json({
      jobs: await db("card_build_jobs").orderBy("due_at", "desc").limit(10),
      catalog: await db("card_catalog").where({ id: 1 }).first(),
      graphs: await db("card_graphs")
        .orderBy("created_at", "desc")
        .limit(30)
        .select("version", "source_revision", "created_at", "source_hash", "published_at"),
      events: await db('card_admin_events').orderBy('created_at', 'desc').limit(30),
      monitoring: { ...metricsSnapshot(), outbox: await db('card_outbox').count({ pending: '*' }).min({ oldestDueAt: 'due_at' }).max({ maxAttempts: 'attempts' }).first() },
      outbox: await db("card_outbox").where("attempts", ">=", 10).limit(30),
    }),
  ),
);
adminCardRoutes.post(
  "/publish",
  validateBody(z.object({ version: z.string().length(64) })),
  asyncHandler(async (req, res) =>
    res.json(await publishGraph(req.body.version, req.user!.id)),
  ),
);
adminCardRoutes.post(
  "/enabled",
  validateBody(z.object({ enabled: z.boolean().optional(), scenes: z.object({ practice: z.boolean().optional(), daily: z.boolean().optional(), friend: z.boolean().optional(), ranked: z.boolean().optional() }).strict().optional() }).strict().refine(v => v.enabled !== undefined || Object.keys(v.scenes ?? {}).length > 0)),
  asyncHandler(async (req, res) => {
    res.json(await configureScenes(req.body, req.user!.id));
  }),
);
adminCardRoutes.post('/rollback',
  validateBody(z.object({ version: z.string().regex(/^[a-f0-9]{64}$/), expectedVersion: z.string().regex(/^[a-f0-9]{64}$/), reason: z.string().trim().min(1).max(300) }).strict()),
  asyncHandler(async (req, res) => res.json(await rollbackGraph(req.body.version, req.body.expectedVersion, req.body.reason, req.user!.id))));
adminCardRoutes.post(
  "/outbox/:id/retry",
  validateParams(idParams),
  asyncHandler(async (req, res) => {
    await db("card_outbox")
      .where({ match_id: req.params.id })
      .update({ attempts: 0, due_at: Date.now(), error: null });
    res.json({ ok: true });
  }),
);

const cardSummaryQuery = z.object({ variant: z.literal('card-link'), hand: variantSchema.default('unlimited') }).strict();
const cardReplayListQuery = cardSummaryQuery.extend({
  scene: z.enum(['all', 'practice', 'daily', 'friend', 'ranked']).default('all'),
  page: z.coerce.number().int().min(1).max(500).default(1),
}).strict();
const cardReplayParams = z.object({ id: z.string().regex(/^[\w-]{1,128}$/) });

export const cardStatsRouter = Router();
cardStatsRouter.use((req, _res, next) => (req.query.variant === 'card-link' ? next() : next('router')));
cardStatsRouter.get(
  '/me',
  rateLimit({ name: 'stats-entertainment', limit: 30, windowSeconds: 60, key: requestIdentity, failClosed: true }),
  validateQuery(cardSummaryQuery),
  asyncHandler(async (req, res) => {
    const owner = requestOwner(req);
    const { hand } = getValidatedQuery<z.infer<typeof cardSummaryQuery>>(req);
    res.json(await cardStats(owner, hand));
  }),
);
cardStatsRouter.get(
  '/replays',
  rateLimit({ name: 'stats-entertainment-replays', limit: 60, windowSeconds: 60, key: requestIdentity, failClosed: true }),
  validateQuery(cardReplayListQuery),
  asyncHandler(async (req, res) => {
    const owner = requestOwner(req);
    const { hand, scene, page } = getValidatedQuery<z.infer<typeof cardReplayListQuery>>(req);
    res.json(await cardReplays(owner, { variant: hand, scene, page }));
  }),
);
cardStatsRouter.get(
  '/games/:id/replay',
  rateLimit({ name: 'stats-entertainment-replay', limit: 60, windowSeconds: 60, key: requestIdentity, failClosed: true }),
  validateParams(cardReplayParams),
  asyncHandler(async (req, res) => {
    const owner = requestOwner(req);
    res.json(await cardReplayDetail(req.params.id, owner));
  }),
);
