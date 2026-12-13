import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Router } from 'express';
import { z } from 'zod';
import { requireAdmin, requireAuth } from '../../../../server/src/middleware/auth';
import {
  asyncHandler,
  getValidatedQuery,
  HttpError,
  validateBody,
  validateParams,
  validateQuery,
} from '../../../../server/src/middleware/common';
import { parseJsonOnce, rejectOversizedBody } from '../../../../server/src/middleware/jsonBody';
import { rateLimit } from '../../../../server/src/middleware/rateLimit';
import { factPlaytest } from './factPlaytest';
import { factCatalogPage, factDecisions, setFactReview } from './factCatalog';
import {
  activateNewsVersion, appendNewsChunk, beginNewsImport, cancelNewsImport, exportNewsRows,
  getNewsVersion, listNewsRows, newsImportance, newsImportMode, newsLibraryInfo, newsVersions, newsBodyReview,
  NEWS_CHUNK_BYTES, NEWS_CHUNK_ROWS, NEWS_MAX_ROWS, previewNewsImport, publishNewsImport,
} from './library';

const version = z.object({ version: z.uuid() });
const revision = z.number().int().min(0);
const page = z.coerce.number().int().min(1).max(3000).optional();
const filter = z.strictObject({
  page,
  version: z.uuid().optional(),
  q: z.string().trim().max(100).optional(),
  importance: newsImportance.optional(),
  scope: z.enum(['events', 'playable']).optional(),
  bodyReview: newsBodyReview.optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  dateField: z.enum(['event', 'published']).optional(),
});

export const timelineNewsAdmin = Router();
timelineNewsAdmin.use(
  requireAuth,
  requireAdmin,
  (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  },
);

timelineNewsAdmin.put(
  '/imports/:version/chunks/:chunk',
  rateLimit({
    name: 'timeline-news-admin-chunks',
    limit: 2000,
    windowSeconds: 60,
    key: (req) => `admin:${req.user!.id}`,
    failClosed: true,
  }),
  rejectOversizedBody(NEWS_CHUNK_BYTES),
  parseJsonOnce(NEWS_CHUNK_BYTES + 'b'),
  validateParams(version.extend({ chunk: z.coerce.number().int().min(0).max(NEWS_MAX_ROWS - 1) })),
  validateBody(z.strictObject({ rows: z.array(z.unknown()).min(1).max(NEWS_CHUNK_ROWS) })),
  asyncHandler(async (req, res) => {
    res.json(await appendNewsChunk('admin:' + req.user!.id, req.params.version, Number(req.params.chunk), req.body.rows));
  }),
);
timelineNewsAdmin.use(
  rateLimit({
    name: 'timeline-news-admin',
    limit: 120,
    windowSeconds: 60,
    key: (req) => `admin:${req.user!.id}`,
    failClosed: true,
  }),
  rejectOversizedBody(64 * 1024),
  parseJsonOnce('64kb'),
);
timelineNewsAdmin.use('/facts/playtest', factPlaytest);
timelineNewsAdmin.get('/', asyncHandler(async (_req, res) => {
  res.json(await newsLibraryInfo());
}));
const factsFilter = z.strictObject({
  topic: z.string().trim().max(100).optional(), disposition: z.string().trim().max(100).optional(),
  rating: z.string().trim().max(100).optional(), q: z.string().trim().max(100).optional(), page,
  manual: z.union([z.enum(factDecisions), z.literal('')]).optional(),
});
timelineNewsAdmin.get('/facts', validateQuery(factsFilter), asyncHandler(async (req, res) => {
  res.json(await factCatalogPage(getValidatedQuery<z.infer<typeof factsFilter>>(req)));
}));
const reviewDecision = z.strictObject({
  factId: z.string().min(1).max(300), fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1), decision: z.enum(factDecisions),
});
timelineNewsAdmin.put('/facts/review', validateBody(reviewDecision), asyncHandler(async (req, res) => {
  const result = await setFactReview(req.body as z.infer<typeof reviewDecision>, 'admin:' + req.user!.id);
  if (!result.ok) throw new HttpError(result.status, result.status === 409 ? 'STALE_ROUND' : 'NOT_FOUND');
  res.status(204).end();
}));
timelineNewsAdmin.get('/entries', validateQuery(filter), asyncHandler(async (req, res) => {
  res.json(await listNewsRows(getValidatedQuery<z.infer<typeof filter>>(req)));
}));
timelineNewsAdmin.get('/versions', validateQuery(z.strictObject({ page })), asyncHandler(async (req, res) => {
  res.json(await newsVersions(Number(req.query.page ?? 1)));
}));
timelineNewsAdmin.get('/export/:version', validateParams(version), asyncHandler(async (req, res) => {
  const id = req.params.version;
  await getNewsVersion(id);
  res.attachment('timeline-news-' + id + '.jsonl');
  res.type('application/x-ndjson');
  try {
    await pipeline(Readable.from(exportNewsRows(id), { objectMode: false }), res);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ERR_STREAM_PREMATURE_CLOSE' && code !== 'ECONNRESET') {
      if (!res.destroyed) throw e;
      console.error('[timeline-news:export]', e);
    }
  }
}));
timelineNewsAdmin.post('/imports', validateBody(z.strictObject({ revision, mode: newsImportMode.optional() })), asyncHandler(async (req, res) => {
  res.status(201).json(await beginNewsImport('admin:' + req.user!.id, req.body.revision, req.body.mode));
}));
timelineNewsAdmin.post(
  '/imports/:version/preview', validateParams(version),
  validateBody(z.strictObject({ chunks: z.number().int().min(1).max(NEWS_MAX_ROWS) })),
  asyncHandler(async (req, res) => {
    res.json(await previewNewsImport('admin:' + req.user!.id, req.params.version, req.body.chunks));
  }),
);
timelineNewsAdmin.post('/imports/:version/publish', validateParams(version), asyncHandler(async (req, res) => {
  res.json(await publishNewsImport('admin:' + req.user!.id, req.params.version));
}));
timelineNewsAdmin.delete('/imports/:version', validateParams(version), asyncHandler(async (req, res) => {
  await cancelNewsImport('admin:' + req.user!.id, req.params.version);
  res.status(204).send();
}));
timelineNewsAdmin.post('/activate', validateBody(version.extend({ revision }).strict()), asyncHandler(async (req, res) => {
  res.json(await activateNewsVersion(req.body.version, req.body.revision));
}));
