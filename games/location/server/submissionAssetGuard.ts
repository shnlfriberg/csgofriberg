import { asyncHandler } from '../../../server/src/middleware/common';
import { rateLimit } from '../../../server/src/middleware/rateLimit';
import fs from 'node:fs/promises';
import { assetPath } from './assets';
import { isProtectedSubmissionAsset } from './submissionAssets';
import type { RequestHandler } from 'express';

/** Mount before express.static: a private resource must never enter shared caches. */
export const publicSubmissionAssetGuard: RequestHandler[] = [
  (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); },
  rateLimit({ name: 'location-asset-global', limit: 6000, windowSeconds: 60, key: () => 'all', failClosed: true }),
  rateLimit({ name: 'location-asset-ip', limit: 600, windowSeconds: 60, failClosed: true }),
  asyncHandler(async (req, res, next) => {
  let filename: string;
  try { filename = decodeURIComponent(req.path); }
  catch { res.set('Cache-Control', 'no-store').status(404).end(); return; }
  if (!/^\/[a-f0-9-]{36}(?:-thumb)?\.webp$/.test(filename)) {
    res.set('Cache-Control', 'no-store').status(404).end(); return;
  }
  const url = '/location-assets' + filename;
  // Random nonexistent UUIDs never reach SQL. Real files still require a fresh
  // ledger check: negative caching would expose a newly staged publication.
  try { if (!(await fs.stat(assetPath(url))).isFile()) { res.status(404).end(); return; } }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { res.status(404).end(); return; }
    throw error;
  }
  if (await isProtectedSubmissionAsset(url)) { res.status(404).end(); return; }
  res.removeHeader('Cache-Control');
  next();
})];
