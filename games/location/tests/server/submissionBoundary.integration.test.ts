import express from 'express';
import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { initDb } from '../../../../server/src/db/init';
import { db } from '../../../../server/src/db/knex';
import { initRedis } from '../../../../server/src/redis';
import { config } from '../../../../server/src/config';
import { signToken, authenticateCookie, invalidateAuthUser } from '../../../../server/src/middleware/auth';
import { requirePow } from '../../../../server/src/middleware/pow';
import { requireAllowedBrowserOrigin } from '../../../../server/src/middleware/browserOrigin';
import { closeRejectedBody } from '../../../../server/src/middleware/rejectUnreadBody';
import { errorHandler } from '../../../../server/src/middleware/common';
import { signPowCookie } from '../../../../server/src/services/pow';
import submissionRoutes from '../../server/submissionRoutes';
import runtimeConfig from '../../../../server/src/routes/runtimeConfig';

describe('submission HTTP security boundary', () => {
  let server: http.Server, base: string, proof: string;
  let unverified: any, verified: any;
  const users: number[] = [];
  const originalEnabled = config.locationSubmissionsEnabled;
  const userAgent = 'isolated-submission-security';
  const cookie = (u: any) => `csgofriberg_session=${signToken(u)}`;
  const input = () => ({ id: randomUUID(), mapId: 'de_dust2', floorId: 'main', u: .2, v: .3, mapVersion: 1, note: 'private note' });
  const send = (u?: any, headers: Record<string, string> = {}, suffix = '') => fetch(base + '/api/location/submissions' + suffix, {
    method: 'POST', headers: { 'User-Agent': userAgent, Cookie: [proof, u && cookie(u)].filter(Boolean).join('; '),
      'Content-Type': 'image/png', 'X-Location-Submission': encodeURIComponent(JSON.stringify(input())), ...headers }, body: Buffer.from('not an image'),
  });
  beforeAll(async () => {
    await initDb(); await initRedis(); config.locationSubmissionsEnabled = true;
    for (const emailVerified of [false, true]) {
      const [row] = await db('users').insert({ username: `boundary-${randomUUID().slice(0, 10)}`, password_hash: 'unused', role: 'user',
        email: `${randomUUID()}@example.invalid`, email_verified_at: emailVerified ? new Date() : null }).returning('*');
      users.push(Number(row.id)); if (emailVerified) verified = row; else unverified = row;
    }
    const app = express();
    app.use(closeRejectedBody);
    app.use(requireAllowedBrowserOrigin);
    app.use('/api/runtime-config', runtimeConfig);
    app.use('/api', requirePow);
    app.use('/api/location/submissions', submissionRoutes);
    app.use(errorHandler);
    server = app.listen(0, '127.0.0.1'); await new Promise<void>(resolve => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
    signPowCookie({ cookie(name: string, value: string) { proof = `${name}=${value}`; } } as any, userAgent, '127.0.0.1', config.powDifficulty);
  });
  afterAll(async () => {
    config.locationSubmissionsEnabled = originalEnabled;
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await db('users').whereIn('id', users).delete();
  });
  it('keeps runtime closure visible without PoW and blocks mutations before bodies', async () => {
    config.locationSubmissionsEnabled = false;
    try {
      expect((await (await fetch(base + '/api/runtime-config')).json()).locationSubmissions.enabled).toBe(false);
      const response = await send(verified);
      expect(response.status).toBe(403); expect(await response.json()).toMatchObject({ code: 'LOCATION_SUBMISSIONS_DISABLED' });
    } finally { config.locationSubmissionsEnabled = true; }
  });
  it('rejects foreign-origin writes even with valid cookies', async () => {
    for (const headers of [{ Origin: 'https://untrusted.invalid' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
      const response = await send(verified, headers);
      expect(response.status).toBe(403); expect(await response.json()).toMatchObject({ code: 'INVALID_ORIGIN' });
    }
  });
  it('preserves PoW, login and verified-email gates', async () => {
    expect((await send(verified, { Cookie: cookie(verified) })).status).toBe(428);
    const guest = await send(); expect(guest.status).toBe(401); expect(await guest.json()).toMatchObject({ code: 'AUTH_REQUIRED' });
    const email = await send(unverified); expect(email.status).toBe(403); expect(await email.json()).toMatchObject({ code: 'EMAIL_VERIFICATION_REQUIRED' });
  });
  it('does not trust cached verified-email or ban state at upload admission', async () => {
    await authenticateCookie(cookie(verified));
    await db('users').where({ id: verified.id }).update({ email_verified_at: null });
    try {
      const response = await send(verified);
      expect(response.status).toBe(403); expect(await response.json()).toMatchObject({ code: 'EMAIL_VERIFICATION_REQUIRED' });
    } finally { await db('users').where({ id: verified.id }).update({ email_verified_at: new Date() }); }
    await db('users').where({ id: verified.id }).update({ banned_at: new Date() });
    try {
      const response = await send(verified);
      // Existing cookie restoration may revoke the session before the upload's
      // fresh ban check; both paths deny admission without accepting a body.
      const payload = await response.json();
      expect([[401, 'AUTH_EXPIRED'], [403, 'USER_BANNED']]).toContainEqual([response.status, payload.code]);
    } finally { await db('users').where({ id: verified.id }).update({ banned_at: null }); await invalidateAuthUser(verified.id); }
  });
  it('allows private image authorization to run after a browser PoW expires', async () => {
    const response = await fetch(`${base}/api/location/submissions/${randomUUID()}/assets/image`, {
      headers: { Cookie: cookie(verified), 'User-Agent': userAgent },
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'LOCATION_SUBMISSION_NOT_FOUND' });
  });
  it('rejects query metadata and oversized or malformed metadata headers', async () => {
    for (const [headers, suffix] of [[{}, '?note=secret'], [{ 'X-Location-Submission': '%not-json' }, ''], [{ 'X-Location-Submission': 'a'.repeat(8193) }, '']] as const) {
      const response = await send(verified, headers, suffix);
      expect(response.status).toBe(400); expect(await response.json()).toMatchObject({ code: 'VALIDATION_FAILED' });
    }
  });
});
