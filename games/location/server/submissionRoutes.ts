import { Router } from 'express';
import { optionalAuth, requireAuth } from '../../../server/src/middleware/auth';
import { asyncHandler, HttpError, validateQuery, validateParams } from '../../../server/src/middleware/common';
import { rateLimit, requestIdentity } from '../../../server/src/middleware/rateLimit';
import { config } from '../../../server/src/config';
import { requestOwner } from './identity';
import { createSubmission, listSubmissions, contributorLeaderboard, submissionInput, submissionPageQuery, preflightSubmission, readSubmissionAsset } from './submissions';
import { z } from 'zod';
import { submissionImageBody, retainSubmissionImageBody, finishSubmissionImageBody, submissionImageSignal } from './submissionImageBody';
import { SUBMISSION_LIMITS } from '@friberg/location-core';

const router = Router();
// Reject excess public work before cookie verification/database restoration.
// Keep IP admission ahead of auth, and place global quota after requireAuth so
// unauthenticated traffic cannot exhaust the site-wide verified submitter cap.
router.post('/',
  (_req, _res, next) => {
    if (!config.locationSubmissionsEnabled) throw new HttpError(403, 'LOCATION_SUBMISSIONS_DISABLED');
    next();
  },
  rateLimit({ name: 'location-submission-ip', limit: SUBMISSION_LIMITS.ipPerHour, windowSeconds: 3600, failClosed: true }));
router.get('/:id/assets/:variant',
  rateLimit({ name: 'location-submission-image-ip', limit: 240, windowSeconds: 60, failClosed: true }));
router.use(optionalAuth);
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.get('/',
  rateLimit({ name: 'location-submission-list', limit: 60, windowSeconds: 60, key: requestIdentity, failClosed: true }),
  validateQuery(submissionPageQuery), asyncHandler(async (req, res) => {
    res.json(await listSubmissions(Number(req.query.page), requestOwner(req).key));
  }));
router.get('/leaderboard',
  rateLimit({ name: 'location-contributors', limit: 30, windowSeconds: 60, key: requestIdentity, failClosed: true }),
  validateQuery(submissionPageQuery), asyncHandler(async (req, res) => {
    if (!config.showLeaderboard) throw new HttpError(404, 'FEATURE_DISABLED');
    res.json(await contributorLeaderboard(requestOwner(req), Number(req.query.page)));
  }));
router.get('/:id/assets/:variant',
  rateLimit({ name: 'location-submission-image', limit: 120, windowSeconds: 60, key: requestIdentity, failClosed: true }),
  validateParams(z.object({ id: z.string().uuid(), variant: z.enum(['image', 'thumbnail']) })),
  asyncHandler(async (req, res) => {
    const asset = await readSubmissionAsset(req.params.id, req.params.variant as 'image' | 'thumbnail', requestOwner(req).key, req.user?.role === 'admin');
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Type': 'image/webp' });
    try {
      await new Promise<void>((resolve, reject) => res.sendFile(asset.path, { cacheControl: false, lastModified: false, etag: false }, error => error ? reject(error) : resolve()));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT' && !res.headersSent) {
        throw new HttpError(404, 'LOCATION_SUBMISSION_NOT_FOUND');
      }
      throw error;
    }
  }));
router.post('/',
  // Emergency closure does not remove existing pending items or review access.
  (_req, _res, next) => {
    if (!config.locationSubmissionsEnabled) throw new HttpError(403, 'LOCATION_SUBMISSIONS_DISABLED');
    next();
  },
  requireAuth,
  rateLimit({ name: 'location-submission-global', limit: 120, windowSeconds: 60, key: () => 'all', failClosed: true }),
  rateLimit({ name: 'location-submission-burst', limit: 30, windowSeconds: 60, key: requestIdentity, failClosed: true }),
  rateLimit({ name: 'location-submission-identity', limit: SUBMISSION_LIMITS.identityPerHour, windowSeconds: 3600, key: requestIdentity, failClosed: true }),
  (req, res, next) => {
    // Metadata must never appear in URLs/access logs. Keep one binary request and
    // the same idempotency ID across retries without introducing multipart parsing.
    const header = req.get('X-Location-Submission');
    if (!header || Buffer.byteLength(header) > 8192 || Object.keys(req.query).length)
      throw new HttpError(400, 'VALIDATION_FAILED');
    let metadata: unknown;
    try { metadata = JSON.parse(decodeURIComponent(header)); }
    catch { throw new HttpError(400, 'VALIDATION_FAILED'); }
    const parsed = submissionInput.safeParse(metadata);
    if (!parsed.success) throw new HttpError(400, 'VALIDATION_FAILED');
    res.locals.submissionInput = parsed.data;
    next();
  },
  asyncHandler(async (req, res, next) => {
    await preflightSubmission(requestOwner(req), res.locals.submissionInput);
    next();
  }),
  (req, _res, next) => {
    if (!req.is(['image/png', 'image/jpeg', 'image/webp'])) throw new HttpError(400, 'LOCATION_INVALID_ASSET');
    next();
  },
  submissionImageBody,
  asyncHandler(async (req, res) => {
    retainSubmissionImageBody(req);
    try {
      const receipt = await createSubmission(requestOwner(req), res.locals.submissionInput, req.body, { signal: submissionImageSignal(req) });
      res.status(201).json(receipt);
    } finally { finishSubmissionImageBody(req); }
  }));
export default router;
