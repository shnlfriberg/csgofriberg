import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '../db/knex';
import { HttpError } from '../middleware/common';
import { assetDirectory, assetPath } from './assets';
import { queueAssetRemoval, flushAssetRemovals } from './assetTasks';
import { legacySubmissionStorage } from './submissionSchema';
import { chargeImageInput, storageLimits, assertStorageRoom, recordDirectoryBytesDelta } from './storageQuota';
import { withKeyLock } from './lock';
import { processSubmissionImage } from './submissionImage';

const positive = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
};
export const submissionLimits = {
  totalPending: positive('LOCATION_SUBMISSION_MAX_PENDING', 1000),
  privateBytes: positive('LOCATION_SUBMISSION_MAX_BYTES', 512 * 1024 ** 2),
  ownerDaily: positive('LOCATION_SUBMISSION_OWNER_DAILY', 60),
  totalDaily: positive('LOCATION_SUBMISSION_TOTAL_DAILY', 1000),
};
// Deliberately outside express.static(assetDirectory); follows isolated test assets.
export const submissionAssetDirectory = `${assetDirectory}.submissions`;
const stageGrace = 60 * 60 * 1000;
const MAX_VERIFIED_PUBLIC_ASSETS = 20_000;
const verifiedPublicAssets = new Set<string>();

export function invalidateVerifiedPublicAsset(...urls: string[]): void {
  for (const url of urls) verifiedPublicAssets.delete(url);
}

export function resetVerifiedPublicAssetsCache(): void {
  verifiedPublicAssets.clear();
}

export async function lockSubmissionLedger(trx: Knex.Transaction): Promise<void> {
  // Local maintenance can legitimately empty the domain; restore this mutex row
  // lazily without relying on another schema migration or Redis lease ownership.
  await trx('location_submission_limits').insert({ key: 'queue', used: 0 }).onConflict('key').ignore();
  await trx('location_submission_limits').where({ key: 'queue' }).update({ used: trx.raw('used + 0') });
}

export function submissionAssetPath(url: string): string {
  if (/^\/location-submission-assets\/[a-f0-9-]{36}(?:-thumb)?\.webp$/.test(url))
    return path.join(submissionAssetDirectory, path.basename(url));
  return assetPath(url); // Strict public UUID validation also protects legacy reads.
}

/** A DB row is persisted before the first file write, so crashes remain recoverable. */
export async function stageSubmissionAsset(input: Buffer, submissionId: string, owner: string, options: { signal?: AbortSignal } = {}) {
  await chargeImageInput(owner, input.length);
  const processed = await processSubmissionImage(input, options);
  if (options.signal?.aborted) throw new HttpError(400, 'INVALID_REQUEST_BODY');
  const id = randomUUID();
  const url = `/location-submission-assets/${id}.webp`;
  const thumbnailUrl = `/location-submission-assets/${id}-thumb.webp`;
  const bytes = processed.full.length + processed.thumbnail.length;
  await fs.mkdir(submissionAssetDirectory, { recursive: true });
  await withKeyLock('location:submission-storage', () => db.transaction(async trx => {
    await lockSubmissionLedger(trx);
    const used = Number((await trx('location_submission_assets').where({ storage: 'private' }).whereIn('state', ['staged', 'pending', 'released', 'deleting']).sum({ bytes: 'bytes' }).first())?.bytes || 0);
    const stat = await fs.statfs(submissionAssetDirectory);
    if (used + bytes > submissionLimits.privateBytes || stat.bavail * stat.bsize < bytes + storageLimits.minimumFree)
      throw new HttpError(429, 'LOCATION_SUBMISSION_STORAGE_LIMIT');
    await trx('location_submission_assets').insert({ id, submission_id: submissionId, storage: 'private',
      image_url: url, thumbnail_url: thumbnailUrl, bytes, state: 'staged', created_at: Date.now(),
      due_at: Date.now() + stageGrace, attempts: 0 });
  }));
  // Do not unlink on error: the durable stage owns cleanup even if the lease was
  // lost after its insert committed, or a file write only partly completed.
  try {
    await db.transaction(async trx => {
      await lockSubmissionLedger(trx);
      if (!await trx('location_submission_assets').where({ id, state: 'staged' }).first('id')) throw new HttpError(409, 'LOCATION_STALE_STATE');
      await fs.writeFile(submissionAssetPath(url), processed.full, { flag: 'wx' });
      await fs.writeFile(submissionAssetPath(thumbnailUrl), processed.thumbnail, { flag: 'wx' });
    });
  } catch (error) {
    await db('location_submission_assets').where({ id }).update({ due_at: Date.now() }).catch(() => undefined);
    throw error;
  }
  return { id, url, thumbnailUrl, hash: createHash('sha256').update(processed.full).digest('hex') };
}

export async function bindSubmissionAsset(trx: Knex.Transaction, assetId: string) {
  await lockSubmissionLedger(trx);
  const bound = await trx('location_submission_assets').where({ id: assetId, state: 'staged' }).update({ state: 'pending', due_at: 0 });
  if (!bound) throw new HttpError(409, 'LOCATION_STALE_STATE');
}

/** Register legacy paths defensively as well as during the additive migration. */
async function registerLegacy(submissionId: string, imageUrl: string, thumbnailUrl: string, trx: Knex | Knex.Transaction = db) {
  if (!imageUrl.startsWith('/location-assets/')) return;
  assetPath(imageUrl); assetPath(thumbnailUrl);
  invalidateVerifiedPublicAsset(imageUrl, thumbnailUrl);
  const existing = await trx('location_submission_assets').where({ id: `legacy-${submissionId}` }).first('id');
  if (existing) return;
  const storage = await legacySubmissionStorage(trx, imageUrl, thumbnailUrl);
  await trx('location_submission_assets').insert({ id: `legacy-${submissionId}`, submission_id: submissionId,
    storage, image_url: imageUrl, thumbnail_url: thumbnailUrl, bytes: 0, state: 'pending',
    created_at: Date.now(), due_at: 0, attempts: 0 }).onConflict('id').ignore();
}

export async function releaseSubmissionSource(trx: Knex.Transaction, submissionId: string, imageUrl: string, thumbnailUrl: string) {
  await registerLegacy(submissionId, imageUrl, thumbnailUrl, trx);
  await trx('location_submission_assets').where({ submission_id: submissionId }).whereIn('storage', ['private', 'legacy', 'legacy-shared'])
    .where({ image_url: imageUrl, thumbnail_url: thumbnailUrl })
    .update({ state: 'released', due_at: Date.now() });
}

/** Never expose the private original: publication receives fresh public UUIDs. */
export async function promoteSubmissionAsset(submissionId: string, imageUrl: string, thumbnailUrl: string, expectedHash: string) {
  await registerLegacy(submissionId, imageUrl, thumbnailUrl);
  const [full, thumbnail] = await Promise.all([fs.readFile(submissionAssetPath(imageUrl)), fs.readFile(submissionAssetPath(thumbnailUrl))]);
  if (createHash('sha256').update(full).digest('hex') !== expectedHash) throw new HttpError(400, 'LOCATION_INVALID_ASSET');
  const id = randomUUID(); const url = `/location-assets/${id}.webp`; const thumb = `/location-assets/${id}-thumb.webp`;
  invalidateVerifiedPublicAsset(url, thumb);
  // Public guard sees this durable staged row before either public file exists.
  await db('location_submission_assets').insert({ id, submission_id: submissionId, storage: 'public',
    image_url: url, thumbnail_url: thumb, bytes: full.length + thumbnail.length, state: 'staged',
    created_at: Date.now(), due_at: Date.now() + stageGrace, attempts: 0 });
  await withKeyLock('location:asset-storage', async () => {
    await assertStorageRoom(assetDirectory, full.length + thumbnail.length, storageLimits.assets);
    await db.transaction(async trx => {
      await lockSubmissionLedger(trx);
      if (!await trx('location_submission_assets').where({ id, state: 'staged' }).first('id')) throw new HttpError(409, 'LOCATION_STALE_STATE');
      await fs.writeFile(assetPath(url), full, { flag: 'wx' });
      await fs.writeFile(assetPath(thumb), thumbnail, { flag: 'wx' });
    });
    recordDirectoryBytesDelta(assetDirectory, full.length + thumbnail.length);
  });
  return { id, url, thumbnailUrl: thumb };
}

export async function publishSubmissionAsset(trx: Knex.Transaction, id: string) {
  await lockSubmissionLedger(trx);
  const changed = await trx('location_submission_assets').where({ id, state: 'staged' }).update({ state: 'published', due_at: 0 });
  if (!changed) throw new HttpError(409, 'LOCATION_STALE_STATE');
}

export function submissionImageUrl(id: string, variant: 'image' | 'thumbnail') {
  return `/api/location/submissions/${id}/assets/${variant}`;
}

export async function readSubmissionAsset(id: string, variant: 'image' | 'thumbnail', ownerKey: string, isAdmin = false): Promise<{ path: string }> {
  const row = await db('location_submissions').where({ id }).first('identity_key', 'payload');
  if (!row || (!isAdmin && row.identity_key !== ownerKey)) throw new HttpError(404, 'LOCATION_SUBMISSION_NOT_FOUND');
  const value = JSON.parse(row.payload);
  return { path: submissionAssetPath(variant === 'image' ? value.imageUrl : value.thumbnailUrl) };
}

/**
 * Cache only immutable URLs already verified as non-protected on disk.
 * Protected URLs are never cached, and errors deliberately propagate so the
 * caller fails closed rather than calling next().
 */
export async function isProtectedSubmissionAsset(url: string): Promise<boolean> {
  if (verifiedPublicAssets.has(url)) return false;
  const ledger = await db('location_submission_assets').where(q => q.where('image_url', url).orWhere('thumbnail_url', url))
    .whereNot('storage', 'legacy-shared').where(q => q.where('storage', 'legacy').orWhereNot('state', 'published')).first('id');
  if (ledger) return true;
  if (verifiedPublicAssets.size >= MAX_VERIFIED_PUBLIC_ASSETS) {
    verifiedPublicAssets.delete(verifiedPublicAssets.values().next().value!);
  }
  verifiedPublicAssets.add(url);
  return false;
}

/** Recover only explicitly managed stages. Never scan/delete arbitrary old files. */
export async function cleanupSubmissionAssets(limit = 20, options: { flushPublic?: boolean } = {}): Promise<void> {
  await withKeyLock('location:submission-asset-cleanup', async () => {
    const rows = await db('location_submission_assets').where('due_at', '>', 0).where('due_at', '<=', Date.now()).orderBy('due_at').limit(limit);
    for (const candidate of rows) {
      try {
        const row = await db.transaction(async trx => {
          // Commit a terminal state before any unlink. A rollback after deleting
          // a file must never resurrect a bindable stage with missing bytes.
          await lockSubmissionLedger(trx);
          const current = await trx('location_submission_assets').where({ id: candidate.id }).first();
          if (!current || Number(current.due_at) <= 0 || Number(current.due_at) > Date.now() || current.state === 'published') return null;
          const pending = await trx('location_submissions').where({ id: current.submission_id }).first('payload');
          if (pending) {
            const value = JSON.parse(pending.payload);
            if (value.imageUrl === current.image_url || value.thumbnailUrl === current.thumbnail_url) {
              await trx('location_submission_assets').where({ id: current.id }).update({ state: 'pending', due_at: 0 });
              return null;
            }
          }
          await trx('location_submission_assets').where({ id: current.id }).update({ state: 'deleting' });
          if (current.storage !== 'private') await queueAssetRemoval(trx, [current.image_url, current.thumbnail_url]);
          return current;
        });
        if (!row) continue;
        if (row.storage === 'private') {
          await Promise.all([row.image_url, row.thumbnail_url].map(url => fs.rm(submissionAssetPath(url), { force: true })));
        }
        // Private URLs were never public; once deletion succeeds no tombstone is
        // needed. Legacy/public guards retain their small durable URL records.
        if (row.storage === 'private') await db('location_submission_assets').where({ id: row.id, state: 'deleting' }).delete();
        else await db('location_submission_assets').where({ id: row.id, state: 'deleting' }).update({ state: 'deleted', bytes: 0, due_at: 0, last_error: null });
      } catch (error) {
        await db('location_submission_assets').where({ id: candidate.id }).update({ attempts: Number(candidate.attempts) + 1,
          due_at: Date.now() + Math.min(3600000, 5000 * 2 ** Math.min(10, Number(candidate.attempts))),
          last_error: error instanceof Error ? error.message.slice(0, 500) : 'IO_ERROR' });
      }
    }
  });
  if (options.flushPublic !== false) await flushAssetRemovals();
}
