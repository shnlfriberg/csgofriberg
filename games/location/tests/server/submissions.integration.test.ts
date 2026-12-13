import express from 'express';
import http from 'node:http';
import fs from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as locks from '../../server/lock';
import { db } from '../../../../server/src/db/knex';
import { initDb } from '../../../../server/src/db/init';
import { config } from '../../../../server/src/config';
import { initRedis } from '../../../../server/src/redis';
import { invalidateCached } from '../../../../server/src/services/queryCache';
import { signToken } from '../../../../server/src/middleware/auth';
import { errorHandler } from '../../../../server/src/middleware/common';
import { rejectOversizedBody } from '../../../../server/src/middleware/jsonBody';
import { assetDirectory, uploadAsset } from '../../server/assets';
import { cleanupSubmissionAssets, submissionAssetPath, submissionLimits, isProtectedSubmissionAsset, readSubmissionAsset, stageSubmissionAsset, bindSubmissionAsset } from '../../server/submissionAssets';
import { ensureSubmissionSchema } from '../../server/submissionSchema';
import { publicSubmissionAssetGuard } from '../../server/submissionAssetGuard';
import { saveQuestion } from '../../server/admin/questions';
import { listMergePoints, mergePoints } from '../../server/admin/pointMerge';
import { adminLocationRoutes } from '../../server/admin/routes';
import submissionRoutes from '../../server/submissionRoutes';
import { acceptedSubmissionCount, claimSubmissions, contributorLeaderboard, createSubmission, listSubmissions, reviewSubmission, preflightSubmission } from '../../server/submissions';
import { locationStatistics } from '../../server/statistics';
import { pool } from '../../server/store';
import type { Identity, LocationSubmission } from '../../server/types';
import { SUBMISSION_LIMITS } from '@friberg/location-core';
import { testMap } from './fixtures';

describe('community question submissions', () => {
  const map = testMap(`test_submission_${randomUUID().slice(0, 8)}`);
  let guest: Identity; let other: Identity;
  const ids: string[] = []; const assets = new Set<string>(); const users: number[] = [];
  let server: http.Server; let base: string; let adminCookie: string; let regularCookie: string; let user: Identity; let adminId: number;
  const cookies = new Map<string, string>();
  const input = (extra = {}) => { const id = randomUUID(); ids.push(id); return { id, mapId: map.id, floorId: map.floors[0].id, u: .25, v: .4, mapVersion: map.version, note: '真实墙面', ...extra }; };
  const picture = (color: string) => sharp({ create: { width: 800, height: 600, channels: 3, background: color } }).png().toBuffer();
  const approval = { decision: 'approve' as const, mapId: map.id, floorId: map.floors[0].id, u: .3, v: .6, mapVersion: map.version, tier: 'medium' as const, verified: true as const, contentVerified: true as const };
  const review = (id: string, data: Parameters<typeof reviewSubmission>[1]) => reviewSubmission(id, data, adminId);
  async function newOwner(label: string): Promise<Identity> {
    const [created] = await db('users').insert({ username: `submission-${label}-${randomUUID().slice(0, 8)}`,
      password_hash: 'test', role: 'user', email: `${randomUUID()}@example.test`, email_verified_at: db.fn.now() }).returning(['id', 'username', 'token_version']);
    users.push(Number(created.id)); const owner = { key: `u:${created.id}`, userId: Number(created.id), name: label };
    cookies.set(owner.key, `csgofriberg_session=${signToken(created)}`); return owner;
  }
  async function remember(id: string) {
    const row = await db('location_submissions').where({ id }).first();
    if (row) { const v: LocationSubmission = JSON.parse(row.payload); assets.add(v.imageUrl); assets.add(v.thumbnailUrl); return v; }
    throw new Error('missing submission');
  }
  function cookie(owner: Identity) { return cookies.get(owner.key) || `csgofriberg_guest=${jwt.sign({ typ: 'guest', key: owner.key.slice(2) }, config.jwtSecret, { expiresIn: '1h' })}`; }
  beforeAll(async () => {
    // The feature is disabled by default; these tests exercise the kept code path.
    config.locationSubmissionsEnabled = true;
    await initDb(); await initRedis();
    await db('location_maps').insert({ id: map.id, payload: JSON.stringify(map) });
    for (const role of ['admin', 'user']) {
      const [created] = await db('users').insert({ username: `submission-${role}-${randomUUID().slice(0, 8)}`, password_hash: 'test', role,
        email: `${randomUUID()}@example.test`, email_verified_at: db.fn.now() }).returning(['id', 'username', 'token_version']);
      users.push(Number(created.id));
      const value = `csgofriberg_session=${signToken(created)}`;
      if (role === 'admin') { adminCookie = value; adminId = Number(created.id); }
      else { regularCookie = value; user = { key: `u:${created.id}`, userId: Number(created.id), name: 'User contributor' }; cookies.set(user.key, value); }
    }
    guest = await newOwner('contributor'); other = await newOwner('other');
    const app = express();
    app.use('/api/location/submissions', submissionRoutes);
    app.use('/api/admin/location', adminLocationRoutes);
    app.use('/api', rejectOversizedBody(64 * 1024));
    app.use('/location-assets', publicSubmissionAssetGuard, express.static(assetDirectory));
    app.use(errorHandler);
    server = app.listen(0); await new Promise<void>(resolve => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterAll(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await db('location_contributions').whereIn('id', ids).delete();
    await db('location_submissions').whereIn('id', ids).delete();
    await db('location_submission_reviews').whereIn('id', ids).delete();
    for (const id of ids) {
      await db('location_versions').where('key', 'like', `question:submission-${id}:%`).delete();
      await db('location_questions').where({ id: `submission-${id}` }).delete();
    }
    const managed = await db('location_submission_assets').whereIn('submission_id', ids).select('image_url', 'thumbnail_url');
    for (const row of managed) { assets.add(row.image_url); assets.add(row.thumbnail_url); }
    await db('location_submission_assets').whereIn('submission_id', ids).delete();
    await db('location_asset_tasks').whereIn('url', [...assets]).delete();
    await db('location_maps').where({ id: map.id }).delete();
    await db('users').whereIn('id', users).delete();
    await Promise.all([...assets].map(url => fs.rm(submissionAssetPath(url), { force: true })));
  });
  it('rejects new uploads while submissions are disabled', async () => {
    config.locationSubmissionsEnabled = false;
    try {
      const data = input();
      const image = await sharp({ create: { width: 360, height: 360, channels: 3, background: '#335577' } }).png().toBuffer();
      const response = await fetch(base + '/api/location/submissions', {
        method: 'POST', headers: { Cookie: cookie(guest), 'Content-Type': 'image/png', 'X-Location-Submission': encodeURIComponent(JSON.stringify(data)) }, body: image,
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ code: 'LOCATION_SUBMISSIONS_DISABLED' });
    } finally {
      config.locationSubmissionsEnabled = true;
    }
  });
  it('requires a currently verified bound email at the service layer without changing guest play identities', async () => {
    const anonymous: Identity = { key: `g:${randomUUID()}`, userId: null, name: 'Guest' };
    await expect(createSubmission(anonymous, input(), Buffer.from('irrelevant'))).rejects.toThrow('AUTH_REQUIRED');
    const owner = await newOwner('email-check');
    await db('users').where({ id: owner.userId }).update({ email_verified_at: null });
    await expect(preflightSubmission(owner)).rejects.toThrow('EMAIL_VERIFICATION_REQUIRED');
    await db('users').where({ id: owner.userId }).update({ email_verified_at: db.fn.now(), email: null });
    await expect(createSubmission(owner, input(), Buffer.from('irrelevant'))).rejects.toThrow('EMAIL_VERIFICATION_REQUIRED');
    await db('users').where({ id: owner.userId }).update({ email: `${randomUUID()}@example.test`, banned_at: db.fn.now() });
    await expect(preflightSubmission(owner)).rejects.toThrow('USER_BANNED');
    await expect(reviewSubmission(randomUUID(), approval, user.userId!)).rejects.toThrow('FORBIDDEN');
  });
  it('allows verified uploads larger than the generic body limit and privately isolates pending screenshots', async () => {
    const data = input();
    const image = await sharp(randomBytes(640 * 640 * 3), { raw: { width: 640, height: 640, channels: 3 } }).png().toBuffer();
    expect(image.length).toBeGreaterThan(64 * 1024);
    const uploaded = await fetch(base + '/api/location/submissions', {
      method: 'POST', headers: { Cookie: cookie(guest), 'Content-Type': 'image/png', 'X-Location-Submission': encodeURIComponent(JSON.stringify(data)),
        'Content-Disposition': 'attachment; filename="screenshot.php.png"; filename*=UTF-8\'\'screenshot.exe.png' }, body: image,
    });
    expect(uploaded.status).toBe(201); expect(await uploaded.json()).toMatchObject({ id: data.id, status: 'pending' });
    const value = await remember(data.id);
    expect(value.imageUrl).toMatch(/^\/location-submission-assets\/[a-f0-9-]{36}\.webp$/);
    expect(await sharp(submissionAssetPath(value.imageUrl)).metadata()).toMatchObject({ format: 'webp', width: 360, height: 360 });
    expect((await pool()).some(q => q.question.imageHash === value.imageHash)).toBe(false);
    const own = await fetch(base + '/api/location/submissions', { headers: { Cookie: cookie(guest) } });
    const listed = (await own.json()).items; expect(listed).toHaveLength(1);
    expect(listed[0].imageUrl).toBe(`/api/location/submissions/${data.id}/assets/image`);
    expect((await fetch(base + listed[0].imageUrl)).status).toBe(404);
    expect((await fetch(base + listed[0].imageUrl, { headers: { Cookie: cookie(other) } })).status).toBe(404);
    const ownedImage = await fetch(base + listed[0].imageUrl, { headers: { Cookie: cookie(guest) } });
    expect(ownedImage.status).toBe(200); expect(ownedImage.headers.get('cache-control')).toContain('no-store');
    expect((await fetch(base + listed[0].imageUrl, { headers: { Cookie: adminCookie } })).status).toBe(200);
    expect((await fetch(base + value.imageUrl.replace('/location-submission-assets/', '/location-assets/'))).status).toBe(404);
    expect((await listSubmissions(1, other.key)).items).toEqual([]);
    const forbidden = await fetch(base + '/api/admin/location/submissions', { headers: { Cookie: regularCookie } });
    expect(forbidden.status).toBe(403);
    const admin = await fetch(base + '/api/admin/location/submissions', { headers: { Cookie: adminCookie } });
    expect((await admin.json()).items.some((s: any) => s.id === data.id)).toBe(true);
  });
  it('deduplicates retries and cropped images, and rejects changed retries without orphan files', async () => {
    const data = input(); const image = await picture('#aabb33');
    await createSubmission(other, data, image); await remember(data.id);
    expect(await createSubmission(other, data, image)).toMatchObject({ status: 'pending' });
    await expect(createSubmission(other, { ...data, u: .8 }, image)).rejects.toThrow('LOCATION_STALE_STATE');
    await expect(createSubmission(guest, input(), image)).rejects.toThrow('LOCATION_DUPLICATE_IMAGE');
    expect((await db('location_submissions').where({ identity_key: other.key })).length).toBe(1);
  });
  it('preserves committed images when a lock reports lease loss after the transaction committed', async () => {
    const owner = await newOwner('lease-loss'); const data = input(); const image = await picture('#ba8714');
    const original = locks.withKeyLock;
    const spy = vi.spyOn(locks, 'withKeyLock').mockImplementation(async (key, handler) => {
      const result = await original(key, handler);
      if (key === 'location:catalog') throw new Error('RESOURCE_LOCK_LOST');
      return result;
    });
    try { await expect(createSubmission(owner, data, image)).rejects.toThrow('RESOURCE_LOCK_LOST'); }
    finally { spy.mockRestore(); }
    const value = await remember(data.id);
    await db('location_submission_assets').where({ submission_id: data.id }).update({ due_at: Date.now() - 1 });
    await cleanupSubmissionAssets();
    await expect(fs.access(submissionAssetPath(value.imageUrl))).resolves.toBeUndefined();
    expect(await createSubmission(owner, data, image)).toMatchObject({ status: 'pending' });
  });
  it('keeps legacy original URLs blocked through rejection while authorized guests can read their pending images', async () => {
    const legacy: Identity = { key: `g:old-${randomUUID()}`, userId: null, name: 'Legacy guest' };
    const data = input(); const asset = await uploadAsset(await picture('#cb8732'), 'question');
    const value = { ...data, imageUrl: asset.url, thumbnailUrl: asset.thumbnailUrl, imageHash: asset.hash, submitterName: legacy.name, createdAt: new Date().toISOString() };
    assets.add(asset.url); assets.add(asset.thumbnailUrl);
    await db('location_submissions').insert({ id: data.id, identity_key: legacy.key, user_id: null, guest_key: legacy.key.slice(2), name: legacy.name,
      image_hash: asset.hash, request_hash: randomBytes(32).toString('hex'), created_at: Date.now(), payload: JSON.stringify(value) });
    await ensureSubmissionSchema(db);
    expect((await fetch(base + asset.url)).status).toBe(404);
    const privateUrl = (await listSubmissions(1, legacy.key)).items[0].imageUrl;
    expect((await fetch(base + privateUrl, { headers: { Cookie: cookie(legacy) } })).status).toBe(200);
    await expect(readSubmissionAsset(data.id, 'image', other.key)).rejects.toThrow('LOCATION_SUBMISSION_NOT_FOUND');
    await review(data.id, { decision: 'reject', reason: 'privacy' });
    expect(await isProtectedSubmissionAsset(asset.url)).toBe(true);
    expect((await fetch(base + asset.url)).status).toBe(404);
    expect((await fetch(base + privateUrl, { headers: { Cookie: cookie(legacy) } })).status).toBe(404);
  });
  it('deletes rejected records, screenshots and pins without granting any credit', async () => {
    const data = input(); await createSubmission(guest, data, await picture('#ce5511')); const value = await remember(data.id);
    await review(data.id, { decision: 'reject', reason: 'quality' });
    expect(await db('location_submissions').where({ id: data.id }).first()).toBeUndefined();
    await expect(fs.access(submissionAssetPath(value.imageUrl))).rejects.toThrow();
    await expect(fs.access(submissionAssetPath(value.thumbnailUrl))).rejects.toThrow();
    expect(await db('location_contributions').where({ id: data.id }).first()).toBeUndefined();
    expect(await db('location_questions').where({ id: `submission-${data.id}` }).first()).toBeUndefined();
    expect(await createSubmission(guest, data, await picture('#ce5511'))).toMatchObject({ status: 'rejected', reason: 'quality' });
    const receipt = await db('location_submission_reviews').where({ id: data.id }).first();
    expect(receipt).toMatchObject({ reviewer_id: adminId, reason: 'quality', decision: 'reject' });
    expect(receipt.audit).not.toContain(data.note);
    expect(await db('location_submissions').where({ id: data.id }).first()).toBeUndefined();
  });
  it('requires admin difficulty and verification; accepts once under concurrent review and manages the result normally', async () => {
    const data = input(); await createSubmission(guest, data, await picture('#153388')); await remember(data.id);
    const reviewHttp = (body: unknown) => fetch(base + `/api/admin/location/submissions/${data.id}/review`, { method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const { tier, ...withoutTier } = approval;
    expect((await reviewHttp(withoutTier)).status).toBe(400);
    expect((await reviewHttp({ ...approval, verified: false })).status).toBe(400);
    expect((await reviewHttp({ ...approval, contentVerified: false })).status).toBe(400);
    expect((await reviewHttp({ ...approval, mapVersion: map.version + 1 })).status).toBe(409);
    const results = await Promise.all([reviewHttp(approval), reviewHttp(approval)]);
    expect(results.every(r => r.status === 200)).toBe(true);
    expect(await acceptedSubmissionCount(guest.key)).toBe(1);
    const question = JSON.parse((await db('location_questions').where({ id: `submission-${data.id}` }).first()).payload);
    expect(question).toMatchObject({ tier: 'medium', u: .3, v: .6, status: 'published' });
    expect((await fetch(base + question.imageUrl)).status).toBe(200);
    expect((await pool()).some(q => q.question.id === question.id)).toBe(true);
    expect(await db('location_submissions').where({ id: data.id }).first()).toBeUndefined();
    await saveQuestion({ ...question, status: 'disabled' });
    expect(await acceptedSubmissionCount(guest.key)).toBe(1);
    await expect(review(data.id, { decision: 'reject', reason: 'quality' })).rejects.toThrow('LOCATION_SUBMISSION_REVIEWED');
  });
  it('ranks guests and players with ties, credits pending claims to the user, and never exposes guest identity keys', async () => {
    const userData = input(); await createSubmission(user, userData, await picture('#128890')); await remember(userData.id);
    await review(userData.id, approval);
    // Model already-existing guest records without reopening anonymous uploads.
    const legacy: Identity = { key: `g:legacy-${randomUUID()}`, userId: null, name: 'Legacy guest' };
    for (const table of ['location_submissions', 'location_contributions']) await db(table).where({ identity_key: guest.key })
      .update({ identity_key: legacy.key, user_id: null, guest_key: legacy.key.slice(2) });
    await db('location_submission_reviews').where({ identity_key: guest.key }).update({ identity_key: legacy.key });
    const board = await contributorLeaderboard(legacy, 1);
    expect(board.currentUser).toMatchObject({ accepted: 1, rank: 1 });
    expect(board.items.filter(r => r.accepted === 1).every(r => r.rank === 1)).toBe(true);
    expect(JSON.stringify(board)).not.toContain(legacy.key.slice(2));
    expect(await claimSubmissions(legacy.key.slice(2), user.userId!, user.name)).toBe(2); // one pending and one accepted
    expect(await acceptedSubmissionCount(legacy.key)).toBe(0);
    expect(await acceptedSubmissionCount(user.key)).toBe(2);
    const pending = (await listSubmissions(1, user.key)).items.find(r => r.id !== userData.id)!;
    await review(pending.id, approval);
    expect(await acceptedSubmissionCount(user.key)).toBe(3);
    expect(await claimSubmissions(legacy.key.slice(2), user.userId!, user.name)).toBe(0);
    const stats = await locationStatistics(user.key, ['hard']);
    expect(stats.personal.acceptedSubmissions).toBe(3); // independent of played difficulty
    await db('users').where({ id: user.userId }).update({ leaderboard_hidden: true });
    await invalidateCached('location:contributor-leaderboard');
    expect((await contributorLeaderboard(user, 1)).items.some(r => r.me)).toBe(false);
    expect((await contributorLeaderboard(user, 1)).currentUser.accepted).toBe(3);
  });
  it('validates map versions, floors and image dimensions before leaving queue data', async () => {
    await expect(createSubmission(other, input({ mapVersion: 999 }), await picture('red'))).rejects.toThrow('LOCATION_CAPTURE_MAP_CHANGED');
    await expect(createSubmission(other, input({ floorId: 'missing' }), await picture('red'))).rejects.toThrow('LOCATION_INVALID_GUESS');
    const small = await sharp({ create: { width: 200, height: 200, channels: 3, background: 'red' } }).png().toBuffer();
    await expect(createSubmission(other, input(), small)).rejects.toThrow('LOCATION_CAPTURE_TOO_SMALL');
  });

  it('keeps same-point images together through claims and reviews, while separating corrected answers and other owners', async () => {
    const owner = await newOwner('batch');
    const pointId = randomUUID();
    const first = input({ pointId }); const second = input({ pointId }); const corrected = input({ pointId });
    const foreign = input({ pointId });
    for (const [data, color, identity] of [
      [first, '#123abc', owner], [second, '#456abc', owner], [corrected, '#789abc', owner], [foreign, '#abcdef', other],
    ] as const) { await createSubmission(identity, data, await picture(color)); await remember(data.id); }
    const a = await remember(first.id); const b = await remember(second.id);
    expect(a.capturePointId).toBe(b.capturePointId);
    expect(a.capturePointId).not.toBe((await remember(foreign.id)).capturePointId);
    const legacyKey = `legacy-batch-${randomUUID()}`;
    await db('location_submissions').where({ identity_key: owner.key }).update({ identity_key: `g:${legacyKey}`, user_id: null, guest_key: legacyKey });
    expect(await claimSubmissions(legacyKey, user.userId!, user.name)).toBe(3);
    await review(first.id, approval);
    await review(second.id, approval);
    await review(corrected.id, { ...approval, u: .8 });
    const readQuestion = async (id: string) => JSON.parse((await db('location_questions').where({ id: `submission-${id}` }).first()).payload);
    const q1 = await readQuestion(first.id); const q2 = await readQuestion(second.id); const q3 = await readQuestion(corrected.id);
    expect(q1.capturePointId).toBe(q2.capturePointId);
    expect(q3.capturePointId).not.toBe(q1.capturePointId);
    expect(q3.u).toBe(.8); // Do not silently snap an individually corrected answer.
    expect(await createSubmission(user, first, await picture('#123abc'))).toMatchObject({ status: 'accepted' });
  });

  it('accepts a batch larger than the former six-per-hour limit through the protected upload route', async () => {
    const owner = await newOwner('many');
    const pointId = randomUUID();
    for (let index = 0; index < 8; index++) {
      const data = input({ pointId });
      const response = await fetch(base + '/api/location/submissions', {
        method: 'POST', headers: { Cookie: cookie(owner), 'Content-Type': 'image/png', 'X-Location-Submission': encodeURIComponent(JSON.stringify(data)) }, body: await picture(`rgb(${index * 25}, 93, 178)`),
      });
      expect(response.status).toBe(201); await remember(data.id);
    }
    expect((await listSubmissions(1, owner.key)).total).toBe(8);
  });

  it('enforces the increased pending limit before decoding another image, while still allowing idempotent retries', async () => {
    const owner = await newOwner('full');
    const data = input({ pointId: randomUUID() }); const image = await picture('#04579e');
    await createSubmission(owner, data, image); await remember(data.id);
    const original = await db('location_submissions').where({ id: data.id }).first();
    const fillers = Array.from({ length: SUBMISSION_LIMITS.pending - 1 }, () => {
      const id = input().id; const imageHash = randomBytes(32).toString('hex');
      return { ...original, id, image_hash: imageHash, payload: JSON.stringify({ ...JSON.parse(original.payload), id, imageHash }) };
    });
    await db('location_submissions').insert(fillers);
    expect(await createSubmission(owner, data, image)).toMatchObject({ status: 'pending' });
    await expect(createSubmission(owner, input(), image)).rejects.toThrow('LOCATION_SUBMISSION_LIMIT');
    expect(Number((await db('location_submissions').where({ identity_key: owner.key }).count({ count: '*' }).first())?.count)).toBe(SUBMISSION_LIMITS.pending);
  });
  it('atomically charges new receipts against daily quotas and checks total queue capacity before receiving images', async () => {
    const owner = await newOwner('daily-quota'); const data = input(); const image = await picture('#4b5139');
    const before = { ...submissionLimits };
    try {
      submissionLimits.ownerDaily = 1;
      await createSubmission(owner, data, image); await remember(data.id);
      expect(await createSubmission(owner, data, image)).toMatchObject({ status: 'pending' });
      await expect(createSubmission(owner, input(), image)).rejects.toThrow('LOCATION_SUBMISSION_DAILY_LIMIT');
      submissionLimits.ownerDaily = before.ownerDaily;
      const total = Number((await db('location_submissions').count({ count: '*' }).first())?.count || 0);
      submissionLimits.totalPending = total;
      await expect(preflightSubmission(other, input())).rejects.toThrow('LOCATION_SUBMISSION_QUEUE_FULL');
      await expect(preflightSubmission(owner, data)).resolves.toBeUndefined();
      submissionLimits.totalPending = before.totalPending;
      const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
      submissionLimits.totalDaily = Number((await db('location_submission_limits').where({ key: `daily:${day}:all` }).first()).used);
      await expect(preflightSubmission(other, input())).rejects.toThrow('LOCATION_SUBMISSION_DAILY_LIMIT');
      submissionLimits.totalDaily = before.totalDaily;
      submissionLimits.privateBytes = 1;
      await expect(preflightSubmission(other, input())).rejects.toThrow('LOCATION_SUBMISSION_STORAGE_LIMIT');
    } finally { Object.assign(submissionLimits, before); }
  });
  it('durably reclaims unbound stages and prevents a reclaimed asset from being bound afterwards', async () => {
    const data = input(); const staged = await stageSubmissionAsset(await picture('#124c89'), data.id, other.key);
    assets.add(staged.url); assets.add(staged.thumbnailUrl);
    await db('location_submission_assets').where({ id: staged.id }).update({ due_at: Date.now() - 1 });
    await cleanupSubmissionAssets();
    expect(await db('location_submission_assets').where({ id: staged.id }).first()).toBeUndefined();
    await expect(fs.access(submissionAssetPath(staged.url))).rejects.toThrow();
    await expect(db.transaction(trx => bindSubmissionAsset(trx, staged.id))).rejects.toThrow('LOCATION_STALE_STATE');
  });

  it('approves into an existing measured question point without creating a point or modifying its existing questions', async () => {
    const original = input(); await createSubmission(other, original, await picture('#9213ab')); await remember(original.id);
    await review(original.id, approval);
    const originalQuestion = JSON.parse((await db('location_questions').where({ id: `submission-${original.id}` }).first()).payload);
    const measured = await saveQuestion({ ...originalQuestion, world: { x: 300, y: 200, z: 42 } });
    const url = base + `/api/admin/location/submission-points?mapId=${map.id}&floorId=${approval.floorId}`;
    expect((await fetch(url, { headers: { Cookie: regularCookie } })).status).toBe(403);
    const response = await fetch(url, { headers: { Cookie: adminCookie } }); expect(response.status).toBe(200);
    const point = (await response.json()).items.find((p: any) => p.capturePointId === measured.capturePointId);
    expect(point).toMatchObject({ u: .3, v: .6, eligible: true, questions: 1 });
    const pending = input(); await createSubmission(other, pending, await picture('#a42bdc')); await remember(pending.id);
    const existingPoint = { capturePointId: point.capturePointId, fingerprint: point.fingerprint };
    const before = Number((await db('location_points').where({ map_id: map.id }).count({ n: '*' }).first())?.n);
    const credit = await acceptedSubmissionCount(other.key);
    const reviewInput = { ...approval, u: .99, v: .99, existingPoint }; // Client cannot move an existing point.
    const result = await fetch(base + `/api/admin/location/submissions/${pending.id}/review`, {
      method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' }, body: JSON.stringify(reviewInput),
    });
    expect(result.status).toBe(200);
    await review(pending.id, reviewInput);
    const saved = JSON.parse((await db('location_questions').where({ id: `submission-${pending.id}` }).first()).payload);
    expect(saved).toMatchObject({ capturePointId: measured.capturePointId, u: .3, v: .6, world: measured.world, tier: 'medium' });
    expect(JSON.parse((await db('location_questions').where({ id: measured.id }).first()).payload)).toEqual(measured);
    expect(Number((await db('location_points').where({ map_id: map.id }).count({ n: '*' }).first())?.n)).toBe(before);
    expect(await acceptedSubmissionCount(other.key)).toBe(credit + 1);
    expect(await db('location_submissions').where({ id: pending.id }).first()).toBeUndefined();
  });

  it('rejects stale, missing and cross-floor targets, retaining the pending submission for another review', async () => {
    const original = input(); await createSubmission(other, original, await picture('#3319ab')); await remember(original.id);
    await review(original.id, approval);
    const q = JSON.parse((await db('location_questions').where({ id: `submission-${original.id}` }).first()).payload);
    const point = (await listMergePoints(map.id, approval.floorId, true)).items.find(p => p.capturePointId === q.capturePointId)!;
    const pending = input(); await createSubmission(other, pending, await picture('#443acd')); const image = await remember(pending.id);
    const oldTarget = { capturePointId: point.capturePointId, fingerprint: point.fingerprint };
    await saveQuestion({ ...q, status: 'disabled' });
    await expect(review(pending.id, { ...approval, existingPoint: oldTarget })).rejects.toThrow('LOCATION_STALE_STATE');
    await expect(review(pending.id, { ...approval, existingPoint: { ...oldTarget, capturePointId: 'nonexistent' } })).rejects.toThrow('LOCATION_STALE_STATE');
    const fresh = (await listMergePoints(map.id, approval.floorId, true)).items.find(p => p.capturePointId === q.capturePointId)!;
    await expect(review(pending.id, { ...approval, floorId: 'lower', existingPoint: { capturePointId: fresh.capturePointId, fingerprint: fresh.fingerprint } })).rejects.toThrow('LOCATION_CAPTURE_POSITION_MISMATCH');
    expect(await db('location_submissions').where({ id: pending.id }).first()).toBeTruthy();
    expect(await db('location_contributions').where({ id: pending.id }).first()).toBeUndefined();
    await expect(fs.access(submissionAssetPath(image.imageUrl))).resolves.toBeUndefined();
    expect((await listMergePoints(map.id, 'lower', true)).items.some(p => p.capturePointId === q.capturePointId)).toBe(false);
  });

  it('does not recreate a source point merged away between preview and approval', async () => {
    const accepted = [];
    for (const color of ['#5518ae', '#6619ba']) {
      const data = input(); await createSubmission(other, data, await picture(color)); await remember(data.id); await review(data.id, approval);
      accepted.push(JSON.parse((await db('location_questions').where({ id: `submission-${data.id}` }).first()).payload));
    }
    const points = (await listMergePoints(map.id, approval.floorId, true)).items;
    const targets = accepted.map(q => { const p = points.find(p => p.capturePointId === q.capturePointId)!; return { capturePointId: p.capturePointId, fingerprint: p.fingerprint }; });
    const pending = input(); await createSubmission(other, pending, await picture('#771aeb')); await remember(pending.id);
    const operationId = randomUUID();
    try {
      await mergePoints({ operationId, ...approval, points: targets, u: .4, v: .5 });
      await expect(review(pending.id, { ...approval, existingPoint: targets[1] })).rejects.toThrow('LOCATION_STALE_STATE');
      expect(await db('location_questions').where({ map_id: map.id, point_id: targets[1].capturePointId })).toHaveLength(0);
      expect(await db('location_submissions').where({ id: pending.id }).first()).toBeTruthy();
    } finally { await db('location_versions').where({ key: `point-merge:${operationId}` }).delete(); }
  });

  it('marks staged orphan assets immediately due when commit fails on a duplicate image', async () => {
    const owner = await newOwner('orphan-reclaim');
    const image = await picture('#2c8d64');
    const first = input();
    await createSubmission(owner, first, image);
    await remember(first.id);

    const dup = input();
    await expect(createSubmission(owner, dup, image)).rejects.toThrow('LOCATION_DUPLICATE_IMAGE');
    const orphan = await db('location_submission_assets').where({ submission_id: dup.id, state: 'staged' }).first();
    expect(orphan).toBeTruthy();
    expect(Number(orphan.due_at)).toBeLessThanOrEqual(Date.now());
    await cleanupSubmissionAssets(20, { flushPublic: false });
    expect(await db('location_submission_assets').where({ submission_id: dup.id }).first()).toBeUndefined();
    await expect(fs.access(submissionAssetPath(orphan.image_url))).rejects.toThrow();
  });
});
