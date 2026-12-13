import express from 'express';
import http, { type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { errorHandler } from '../../../../server/src/middleware/common';
import { closeRejectedBody } from '../../../../server/src/middleware/rejectUnreadBody';
import { createSubmissionImageBody, finishSubmissionImageBody, retainSubmissionImageBody, submissionImageSignal } from '../../server/submissionImageBody';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
});
async function appFor(handler: express.RequestHandler, timeouts: { totalMs?: number; idleMs?: number } = {}, before?: express.RequestHandler) {
  const app = express(); if (before) app.use(before); app.post('/', createSubmissionImageBody(timeouts), handler); app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1'); servers.push(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  return `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
}
const respond: express.RequestHandler = (req, res) => { retainSubmissionImageBody(req); try { res.json({ bytes: req.body.length }); } finally { finishSubmissionImageBody(req); } };
function slowRequest(url: string) {
  const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'image/png', 'Transfer-Encoding': 'chunked' } });
  const result = new Promise<{ status: number; body: string }>((resolve, reject) => {
    req.on('error', (error: NodeJS.ErrnoException) => error.code === 'ECONNRESET' ? resolve({ status: 0, body: 'CONNECTION_RESET' }) : reject(error)); req.on('response', res => {
      let body = ''; res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body }));
      res.on('error', (error: NodeJS.ErrnoException) => error.code === 'ECONNRESET' ? resolve({ status: 0, body: 'CONNECTION_RESET' }) : reject(error));
    });
  });
  req.write(Buffer.from('x'));
  return { req, result };
}

describe('bounded community upload body', () => {
  it('accepts binary bodies and rejects compressed or oversized declared input before processing', async () => {
    const url = await appFor(respond);
    const uploaded = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: Buffer.alloc(70_000) });
    expect(uploaded.status).toBe(200); expect(await uploaded.json()).toEqual({ bytes: 70_000 });
    const compressed = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'image/png', 'Content-Encoding': 'gzip' }, body: Buffer.from('compressed') });
    expect(compressed.status).toBe(415);
    expect(await compressed.json()).toEqual({ code: 'LOCATION_UPLOAD_ENCODING_UNSUPPORTED' });
    const large = await new Promise<number>((resolve, reject) => {
      const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'image/png', 'Content-Length': 16 * 1024 * 1024 + 1 } }, res => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject); req.end();
    });
    expect(large).toBe(413);
  });

  it('times out stalled and continuously trickling bodies, freeing their permits', async () => {
    const url = await appFor(respond, { totalMs: 180, idleMs: 70 });
    const idle = slowRequest(url);
    expect([0, 408]).toContain((await idle.result).status);
    idle.req.destroy();
    const trickle = slowRequest(url);
    const timer = setInterval(() => { if (!trickle.req.destroyed) trickle.req.write('x'); }, 20);
    try { expect([0, 408]).toContain((await trickle.result).status); }
    finally { clearInterval(timer); trickle.req.destroy(); }
    const good = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: 'valid-size' });
    expect(good.status).toBe(200);
  });

  it('enforces the streaming byte ceiling when Content-Length is absent', async () => {
    const url = await appFor(respond);
    const overflow = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'image/png', 'Transfer-Encoding': 'chunked' } });
      let receivedResponse = false;
      req.on('error', error => { if (!receivedResponse) reject(error); });
      req.on('response', res => {
        receivedResponse = true;
        let body = ''; res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode!, body }));
      });
      req.end(Buffer.alloc(16 * 1024 * 1024 + 1));
    });
    expect(overflow.status).toBe(413);
    expect(JSON.parse(overflow.body)).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', maxBytes: 16 * 1024 * 1024 });
    expect((await fetch(url, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: 'recovered' })).status).toBe(200);
  });

  it('keeps disconnected processing bodies charged until their finally handler completes', async () => {
    const held: express.Request[] = [];
    const url = await appFor((req) => { retainSubmissionImageBody(req); held.push(req); });
    const clients = [0, 1].map(() => {
      const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'image/png' } });
      req.on('error', () => {}); req.end('body'); return req;
    });
    const deadline = Date.now() + 1000;
    while (held.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    expect(held).toHaveLength(2);
    clients.forEach(req => req.destroy());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(held.every(req => submissionImageSignal(req)?.aborted)).toBe(true);
    const limited = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: 'new' });
    expect(limited.status).toBe(429);
    for (const req of held) { finishSubmissionImageBody(req); finishSubmissionImageBody(req); expect(req.body).toBeUndefined(); }
    const normal = await appFor(respond);
    expect((await fetch(normal, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: 'released' })).status).toBe(200);
  });

  it('does not reserve permits for connections closed during asynchronous preflight', async () => {
    let admitted = 0;
    const url = await appFor(respond, {}, (_req, _res, next) => { admitted++; setTimeout(next, 40); });
    const abandoned = [0, 1].map(() => {
      const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'image/png' } });
      req.on('error', () => {}); req.end('abandoned'); return req;
    });
    const deadline = Date.now() + 1000;
    while (admitted < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
    expect(admitted).toBe(2); abandoned.forEach(req => req.destroy());
    await new Promise(resolve => setTimeout(resolve, 70));
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: 'new request' });
    expect(response.status).toBe(200);
  });

  it.each([401, 429])('closes an unread slow body rejected with %i before the receiver', async (status) => {
    const url = await appFor(respond, {}, (req, res, next) => {
      closeRejectedBody(req, res, () => res.status(status).json({ code: 'EARLY_REJECTION' }));
    });
    const { req, result } = slowRequest(url);
    const closed = new Promise<void>(resolve => req.once('close', resolve));
    const response = await result;
    expect([0, status]).toContain(response.status);
    let timeout: NodeJS.Timeout | undefined;
    await Promise.race([closed, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Rejected body connection stayed open')), 1000); })]);
    clearTimeout(timeout);
  });

  it('limits each authenticated user to one concurrent upload while allowing another user to use the second slot', async () => {
    const held: express.Request[] = [];
    const url = await appFor(
      (req) => { retainSubmissionImageBody(req); held.push(req); },
      {},
      (req, _res, next) => {
        const id = Number(req.headers['x-test-user']);
        if (id) req.user = { id, username: `u${id}`, role: 'user', email: `u${id}@example.test`, emailVerified: true };
        next();
      },
    );
    const first = http.request(url, { method: 'POST', headers: { 'Content-Type': 'image/png', 'x-test-user': '10' } });
    first.on('error', () => {}); first.end('u10-first');
    const deadline = Date.now() + 1000;
    while (held.length < 1 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    expect(held).toHaveLength(1);

    const sameUser = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'image/png', 'x-test-user': '10' }, body: 'u10-second' });
    expect(sameUser.status).toBe(429);
    expect(await sameUser.json()).toEqual({ code: 'LOCATION_BUSY' });

    const otherUser = http.request(url, { method: 'POST', headers: { 'Content-Type': 'image/png', 'x-test-user': '20' } });
    otherUser.on('error', () => {}); otherUser.end('u20-first');
    const deadline2 = Date.now() + 1000;
    while (held.length < 2 && Date.now() < deadline2) await new Promise(resolve => setTimeout(resolve, 5));
    expect(held).toHaveLength(2);

    const thirdUser = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'image/png', 'x-test-user': '30' }, body: 'u30-first' });
    expect(thirdUser.status).toBe(429);

    first.destroy(); otherUser.destroy();
    for (const req of held) finishSubmissionImageBody(req);
    const normal = await appFor(respond, {}, (req, _res, next) => {
      req.user = { id: 10, username: 'u10', role: 'user', email: 'u10@example.test', emailVerified: true };
      next();
    });
    expect((await fetch(normal, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: 'u10-after' })).status).toBe(200);
  });
});
