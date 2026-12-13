import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Knex } from 'knex';
import { db } from '../../../server/src/db/knex';
import { HttpError } from '../../../server/src/middleware/common';
import { guestNameFromKey, userNameFromUsername } from '../../../server/src/services/identityDisplay';
import { cached, invalidateCached } from '../../../server/src/services/queryCache';
import { withKeyLock } from './lock';
import { maps } from './store';
import { saveQuestion } from './admin/questions';
import { guessSchema } from './validation';
import type { ContributorBoard, Identity, LocationSubmission, SubmissionPage } from './types';
import { SUBMISSION_LIMITS } from '@friberg/location-core';
import { bindSubmissionAsset, cleanupSubmissionAssets, lockSubmissionLedger, promoteSubmissionAsset, publishSubmissionAsset,
  releaseSubmissionSource, stageSubmissionAsset, submissionImageUrl, submissionLimits } from './submissionAssets';
export { readSubmissionAsset, isProtectedSubmissionAsset } from './submissionAssets';

export const submissionInput = z.object({
  id: z.string().uuid(), mapId: guessSchema.shape.mapId, floorId: guessSchema.shape.floorId,
  u: z.coerce.number().finite().min(0).max(1), v: z.coerce.number().finite().min(0).max(1),
  mapVersion: z.coerce.number().int().positive(), note: z.string().trim().max(500).default(''),
  pointId: z.string().uuid().optional(),
}).strict();
export const submissionPageQuery = z.object({ page: z.coerce.number().int().min(1).max(10000).default(1) });
export const submissionReview = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('reject'), reason: z.enum(['quality', 'duplicate', 'privacy', 'unsafe', 'copyright', 'other']),
    reviewNote: z.string().trim().max(500).optional() }).strict(),
  guessSchema.extend({ decision: z.literal('approve'), tier: z.enum(['easy', 'medium', 'hard']),
    mapVersion: z.number().int().positive(), verified: z.literal(true), contentVerified: z.literal(true),
    existingPoint: z.object({ capturePointId: z.string().min(1).max(160), fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional(),
  }).strict(),
]);

type Database = Knex | Knex.Transaction;
type SubmissionReceipt = { id: string; status: 'pending' | 'accepted' | 'rejected'; reason?: string };

async function verifiedSubmitter(owner: Identity, instance: Database = db): Promise<void> {
  if (owner.userId === null || owner.key !== `u:${owner.userId}`) throw new HttpError(401, 'AUTH_REQUIRED');
  const user = await instance('users').where({ id: owner.userId }).first('email', 'email_verified_at', 'banned_at');
  if (!user) throw new HttpError(401, 'AUTH_REQUIRED');
  if (user.banned_at) throw new HttpError(403, 'USER_BANNED');
  if (!user.email || !user.email_verified_at) throw new HttpError(403, 'EMAIL_VERIFICATION_REQUIRED');
}

async function authorizedReviewer(id: number, instance: Database = db): Promise<void> {
  if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(403, 'FORBIDDEN');
  const reviewer = await instance('users').where({ id }).first('role', 'banned_at');
  if (!reviewer || reviewer.role !== 'admin' || reviewer.banned_at) throw new HttpError(403, 'FORBIDDEN');
}

async function assertSubmitterNotBanned(row: { user_id: number | null; guest_key: string | null }, instance: Database = db): Promise<void> {
  const submitter = row.user_id !== null ? await instance('users').where({ id: row.user_id }).first('banned_at') :
    row.guest_key ? await instance('guest_accounts').where({ guest_key: row.guest_key }).first('banned_at') : null;
  if (submitter?.banned_at) throw new HttpError(403, 'LOCATION_SUBMITTER_BANNED');
}

async function existingReceipt(id: string, ownerKey: string, fingerprint?: string, instance: Database = db): Promise<SubmissionReceipt | null> {
  for (const table of ['location_submission_reviews', 'location_submissions', 'location_contributions']) {
    const existing = await instance(table).where({ id }).first();
    if (!existing) continue;
    if (existing.identity_key !== ownerKey) throw new HttpError(404, 'LOCATION_SUBMISSION_NOT_FOUND');
    if (fingerprint && existing.request_hash !== fingerprint) throw new HttpError(409, 'LOCATION_STALE_STATE');
    return { id, status: table === 'location_submissions' ? 'pending' : existing.decision === 'reject' ? 'rejected' : 'accepted',
      ...(existing.decision === 'reject' ? { reason: existing.reason } : {}) };
  }
  return null;
}

async function checkQueueCapacity(ownerKey: string, instance: Database = db): Promise<void> {
  const own = Number((await instance('location_submissions').where({ identity_key: ownerKey }).count({ count: '*' }).first())?.count || 0);
  if (own >= SUBMISSION_LIMITS.pending) throw new HttpError(429, 'LOCATION_SUBMISSION_LIMIT');
  const total = Number((await instance('location_submissions').count({ count: '*' }).first())?.count || 0);
  if (total >= submissionLimits.totalPending) throw new HttpError(429, 'LOCATION_SUBMISSION_QUEUE_FULL');
}

function dailyKeys(ownerKey: string) {
  const date = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  return [[`daily:${date}:all`, submissionLimits.totalDaily], [`daily:${date}:${ownerKey}`, submissionLimits.ownerDaily]] as const;
}

/** Cheap fresh authorization/capacity check before accepting a large body. */
export async function preflightSubmission(owner: Identity, input?: Pick<z.infer<typeof submissionInput>, 'id'>): Promise<void> {
  await verifiedSubmitter(owner);
  if (input && await existingReceipt(input.id, owner.key)) return;
  await checkQueueCapacity(owner.key);
  for (const [key, limit] of dailyKeys(owner.key)) {
    if (Number((await db('location_submission_limits').where({ key }).first('used'))?.used || 0) >= limit)
      throw new HttpError(429, 'LOCATION_SUBMISSION_DAILY_LIMIT');
  }
  const used = Number((await db('location_submission_assets').where({ storage: 'private' }).whereIn('state', ['staged', 'pending', 'released', 'deleting']).sum({ bytes: 'bytes' }).first())?.bytes || 0);
  if (used >= submissionLimits.privateBytes) throw new HttpError(429, 'LOCATION_SUBMISSION_STORAGE_LIMIT');
}

async function chargeDaily(trx: Knex.Transaction, ownerKey: string) {
  for (const [key, limit] of dailyKeys(ownerKey)) {
    await trx('location_submission_limits').insert({ key, used: 0 }).onConflict('key').ignore();
    const charged = await trx('location_submission_limits').where({ key }).where('used', '<', limit).increment('used', 1);
    if (!charged) throw new HttpError(429, 'LOCATION_SUBMISSION_DAILY_LIMIT');
  }
}

export async function createSubmission(owner: Identity, rawInput: z.infer<typeof submissionInput>, bytes: Buffer, options: { signal?: AbortSignal } = {}): Promise<SubmissionReceipt> {
  const parsed = submissionInput.safeParse(rawInput);
  if (!parsed.success) throw new HttpError(400, 'VALIDATION_FAILED');
  const input = parsed.data;
  await verifiedSubmitter(owner);
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new HttpError(400, 'LOCATION_INVALID_ASSET');
  const fingerprint = createHash('sha256').update(bytes).update(JSON.stringify(input)).digest('hex');
  const receipt = await existingReceipt(input.id, owner.key, fingerprint);
  if (receipt) return receipt;
  await preflightSubmission(owner, input);
  const map = (await maps()).find(item => item.id === input.mapId && item.enabled);
  if (!map || !map.floors.some(f => f.id === input.floorId && f.radarUrl)) throw new HttpError(400, 'LOCATION_INVALID_GUESS');
  if (map.version !== input.mapVersion) throw new HttpError(409, 'LOCATION_CAPTURE_MAP_CHANGED');
  // Image parsing happens outside every catalog/submission lock.
  const asset = await stageSubmissionAsset(bytes, input.id, owner.key, options);
  const { pointId, ...details } = input;
  const capturePointId = pointId ? 'community-' + createHash('sha256')
    .update(JSON.stringify([owner.key, pointId, input.mapId, input.floorId, input.mapVersion, input.u, input.v])).digest('hex').slice(0, 40) : undefined;
  const value: LocationSubmission = { ...details, ...(capturePointId ? { capturePointId } : {}), submitterName: owner.name,
    imageUrl: asset.url, thumbnailUrl: asset.thumbnailUrl, imageHash: asset.hash, createdAt: new Date().toISOString() };
  // Never directly unlink in a catch. The stage ledger survives crashes and lost
  // leases, and cleanup checks committed references before removing anything.
  // If the commit rejects while the asset is still staged, mark it due now so
  // rejected/duplicate uploads do not occupy the private byte quota for an hour.
  try {
    return await withKeyLock('location:submissions', () => withKeyLock('location:catalog', () => db.transaction(async trx => {
      await lockSubmissionLedger(trx);
      await verifiedSubmitter(owner, trx);
      const committed = await existingReceipt(input.id, owner.key, fingerprint, trx);
      if (committed) return committed;
      if (options.signal?.aborted) throw new HttpError(400, 'INVALID_REQUEST_BODY');
      await checkQueueCapacity(owner.key, trx);
      const currentRow = await trx('location_maps').where({ id: input.mapId }).first('payload');
      const current = currentRow ? JSON.parse(currentRow.payload) : null;
      if (!current?.enabled || current.version !== input.mapVersion) throw new HttpError(409, 'LOCATION_CAPTURE_MAP_CHANGED');
      if (await trx('location_questions').where({ image_hash: asset.hash }).first() ||
          await trx('location_submissions').where({ image_hash: asset.hash }).first()) throw new HttpError(409, 'LOCATION_DUPLICATE_IMAGE');
      // Only safety/privacy/rights rejections suppress exact-image reuploads across
      // UUIDs. Quality corrections remain possible under the normal daily quota.
      if (await trx('location_submission_reviews').where({ image_hash: asset.hash, decision: 'reject' })
        .whereIn('reason', ['privacy', 'unsafe', 'copyright']).first()) throw new HttpError(409, 'LOCATION_SUBMISSION_CONTENT_REJECTED');
      await chargeDaily(trx, owner.key);
      await trx('location_submissions').insert({ id: input.id, identity_key: owner.key, user_id: owner.userId,
        guest_key: null, name: owner.name, image_hash: asset.hash, request_hash: fingerprint, created_at: Date.now(), payload: JSON.stringify(value) });
      await bindSubmissionAsset(trx, asset.id);
      return { id: input.id, status: 'pending' as const };
    })));
  } catch (error) {
    await db('location_submission_assets').where({ id: asset.id, state: 'staged' }).update({ due_at: Date.now() }).catch(() => undefined);
    throw error;
  }
}

export async function listSubmissions(page: number, owner?: string): Promise<SubmissionPage> {
  const query = db('location_submissions');
  if (owner) query.where({ identity_key: owner });
  const total = Number((await query.clone().count({ count: '*' }).first())?.count || 0);
  const rows = await query.orderBy('created_at', 'asc').orderBy('id').limit(12).offset((page - 1) * 12).select('payload', 'name');
  return { items: rows.map(row => { const value = JSON.parse(row.payload); return { ...value, submitterName: row.name,
    imageUrl: submissionImageUrl(value.id, 'image'), thumbnailUrl: submissionImageUrl(value.id, 'thumbnail') }; }), total, page, pageSize: 12 };
}

export async function acceptedSubmissionCount(owner?: string): Promise<number> {
  const query = db('location_contributions');
  if (owner) query.where({ identity_key: owner });
  return Number((await query.count({ count: '*' }).first())?.count || 0);
}

export async function reviewSubmission(id: string, rawInput: z.infer<typeof submissionReview>, reviewerId: number) {
  const parsed = submissionReview.safeParse(rawInput);
  if (!parsed.success) throw new HttpError(400, 'VALIDATION_FAILED');
  const input = parsed.data;
  await authorizedReviewer(reviewerId);
  let shouldCleanupPrivate = false;
  let approvedOwnerKey: string | null = null;
  const result = await withKeyLock('location:submissions', async () => {
    const reviewed = await db('location_submission_reviews').where({ id }).first();
    if (reviewed) {
      if (reviewed.decision !== input.decision) throw new HttpError(409, 'LOCATION_SUBMISSION_REVIEWED');
      return reviewed.decision === 'approve' ? { accepted: true, questionId: reviewed.question_id } : { accepted: false, reason: reviewed.reason };
    }
    const credit = await db('location_contributions').where({ id }).first();
    if (credit && input.decision === 'approve') return { accepted: true, questionId: credit.question_id };
    if (credit) throw new HttpError(409, 'LOCATION_SUBMISSION_REVIEWED');
    const row = await db('location_submissions').where({ id }).first();
    if (!row) throw new HttpError(404, 'LOCATION_SUBMISSION_NOT_FOUND');
    const value: LocationSubmission = JSON.parse(row.payload);
    const audit = (question?: { mapId: string; floorId: string; u: number; v: number; mapVersion: number; tier: string }) => JSON.stringify({
      submitted: { mapId: value.mapId, floorId: value.floorId, u: value.u, v: value.v, mapVersion: value.mapVersion },
      ...(question ? { approved: { mapId: question.mapId, floorId: question.floorId, u: question.u, v: question.v,
        mapVersion: question.mapVersion, tier: question.tier }, positionVerified: true, contentVerified: true } : {}),
    });
    const receipt = { id, identity_key: row.identity_key, request_hash: row.request_hash, image_hash: row.image_hash,
      decision: input.decision, reason: input.decision === 'reject' ? input.reason : null,
      review_note: input.decision === 'reject' ? input.reviewNote || null : null, reviewer_id: reviewerId, reviewed_at: Date.now() };
    if (input.decision === 'reject') {
      await db.transaction(async trx => {
        await authorizedReviewer(reviewerId, trx);
        await trx('location_submission_reviews').insert({ ...receipt, question_id: null, audit: audit() });
        await releaseSubmissionSource(trx, id, value.imageUrl, value.thumbnailUrl);
        await trx('location_submissions').where({ id }).delete();
      });
      shouldCleanupPrivate = true;
      return { accepted: false, reason: input.reason };
    }
    await assertSubmitterNotBanned(row);
    const map = (await maps()).find(item => item.id === input.mapId && item.enabled);
    if (!map || !map.floors.some(f => f.id === input.floorId && f.radarUrl)) throw new HttpError(400, 'LOCATION_INVALID_GUESS');
    if (map.version !== input.mapVersion) throw new HttpError(409, 'LOCATION_CAPTURE_MAP_CHANGED');
    // A reviewer may correct individual pictures to different answers. Group only
    // matching reviewed positions; saveQuestion must never silently snap a newly
    // reviewed answer to a sibling that was accepted with different coordinates.
    const pointGroup = value.capturePointId ? 'community-' + createHash('sha256')
      .update(JSON.stringify([value.capturePointId, input.mapId, input.floorId, input.mapVersion, input.u, input.v]))
      .digest('hex').slice(0, 40) : `community-${id}`;
    const publishedAsset = await promoteSubmissionAsset(id, value.imageUrl, value.thumbnailUrl, value.imageHash);
    const question = await saveQuestion({
      id: `submission-${id}`, capturePointId: input.existingPoint?.capturePointId || pointGroup, mapId: input.mapId, floorId: input.floorId,
      u: input.u, v: input.v, mapVersion: input.mapVersion, tier: input.tier, status: 'published',
      imageUrl: publishedAsset.url, thumbnailUrl: publishedAsset.thumbnailUrl, imageHash: value.imageHash,
      capturedAt: value.createdAt, build: '', source: `投稿 / ${row.name}`,
    }, undefined, { expectedMapVersion: input.mapVersion, existingPointFingerprint: input.existingPoint?.fingerprint, onSaved: async (trx, saved) => {
      await authorizedReviewer(reviewerId, trx);
      await assertSubmitterNotBanned(row, trx);
      await trx('location_submission_reviews').insert({ ...receipt, question_id: saved.id, audit: audit(saved) });
      await trx('location_contributions').insert({ id, identity_key: row.identity_key, user_id: row.user_id,
        guest_key: row.guest_key, name: row.name, question_id: saved.id, request_hash: row.request_hash, accepted_at: Date.now() });
      await publishSubmissionAsset(trx, publishedAsset.id);
      await releaseSubmissionSource(trx, id, value.imageUrl, value.thumbnailUrl);
      await trx('location_submissions').where({ id }).delete();
    } });
    shouldCleanupPrivate = true;
    approvedOwnerKey = String(row.identity_key);
    return { accepted: true, questionId: question.id };
  });
  // Reclaim private source files right after releasing the submission lock;
  // public asset reference scans stay on the background asset-removals worker.
  if (shouldCleanupPrivate) {
    await invalidateCached(
      'location:contributor-leaderboard',
      ...(approvedOwnerKey ? [`location:stats:personal:v1:${approvedOwnerKey}`] : []),
    );
    await cleanupSubmissionAssets(20, { flushPublic: false }).catch(error => console.error('[location:submission-cleanup]', error));
  }
  return result;
}

export async function claimSubmissions(guestKey: string, userId: number, name: string): Promise<number> {
  const claimed = await withKeyLock('location:submissions', () => db.transaction(async trx => {
    let count = 0;
    for (const table of ['location_submissions', 'location_contributions']) {
      count += Number(await trx(table).where({ identity_key: `g:${guestKey}` })
        .update({ identity_key: `u:${userId}`, user_id: userId, guest_key: null, name }));
    }
    await trx('location_submission_reviews').where({ identity_key: `g:${guestKey}` }).update({ identity_key: `u:${userId}` });
    return count;
  }));
  if (claimed > 0) {
    await invalidateCached(
      'location:contributor-leaderboard',
      `location:stats:personal:v1:g:${guestKey}`,
      `location:stats:personal:v1:u:${userId}`,
    );
  }
  return claimed;
}

export async function contributorLeaderboard(owner: Identity, page: number): Promise<ContributorBoard> {
  const rankedRows = await cached('location:contributor-leaderboard', 60, async () => {
    const counts = db('location_contributions as c')
      .leftJoin('users as u', 'u.id', 'c.user_id').leftJoin('guest_accounts as g', 'g.guest_key', 'c.guest_key')
      .where(q => q.whereNull('c.user_id').orWhere('u.leaderboard_hidden', false))
      .whereNull('u.banned_at').whereNull('g.banned_at')
      .select('c.identity_key', 'c.user_id', 'c.guest_key', 'u.username').min({ name: 'c.name' })
      .groupBy('c.identity_key', 'c.user_id', 'c.guest_key', 'u.username').count({ accepted: 'c.id' });
    const rows = await db.with('ranked', db.from(counts.as('counts')).select('*', db.raw('rank() over (order by accepted desc) as rank')))
      .from('ranked')
      .orderBy('accepted', 'desc')
      .orderBy('identity_key');
    return rows.map((row: any) => ({
      identityKey: String(row.identity_key),
      id: createHash('sha256').update(row.identity_key).digest('hex').slice(0, 24),
      displayId: row.username ? userNameFromUsername(row.username) : row.guest_key ? guestNameFromKey(row.guest_key) : row.name,
      accepted: Number(row.accepted),
      rank: Number(row.rank),
    }));
  }, { localTtlMs: 10_000, staleSeconds: 300 });
  const start = (page - 1) * 50;
  const pageRows = rankedRows.slice(start, start + 50);
  const ownEntry = rankedRows.find(row => row.identityKey === owner.key);
  let ownAccepted: number;
  let ownRank: number | null;
  if (ownEntry) {
    ownAccepted = ownEntry.accepted;
    ownRank = ownEntry.rank;
  } else {
    ownAccepted = await acceptedSubmissionCount(owner.key);
    ownRank = null;
  }
  return {
    items: pageRows.map(({ identityKey, ...row }) => ({
      ...row,
      me: identityKey === owner.key,
    })),
    currentUser: { displayId: owner.name, accepted: ownAccepted, rank: ownRank },
    page,
    hasNext: rankedRows.length > start + 50,
  };
}
