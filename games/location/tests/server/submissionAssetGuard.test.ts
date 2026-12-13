import express from 'express';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { publicSubmissionAssetGuard } from '../../server/submissionAssetGuard';
import { errorHandler } from '../../../../server/src/middleware/common';

const state = vi.hoisted(() => ({ directory: '', protected: vi.fn(), limit: vi.fn() }));
vi.mock('../../../../server/src/config', () => ({ config: { redisRequired: true } }));
vi.mock('../../../../server/src/redis', () => ({ redis: () => ({}), redisKey: (key: string) => key, evalCommandScript: (...args: unknown[]) => state.limit(...args) }));
vi.mock('../../server/assets', () => ({ assetPath: (url: string) => path.join(state.directory, path.basename(url)) }));
vi.mock('../../server/submissionAssets', () => ({ isProtectedSubmissionAsset: (...args: unknown[]) => state.protected(...args) }));
const id = '12345678-1234-1234-1234-123456789abc';
let server: Server, base: string;
beforeAll(async () => {
  state.directory = await fs.mkdtemp(path.join(os.tmpdir(), 'submission-guard-'));
  await fs.writeFile(path.join(state.directory, `${id}.webp`), 'inert test image');
  const app = express();
  app.use('/location-assets', publicSubmissionAssetGuard, express.static(state.directory, { index: false, fallthrough: false, maxAge: '1y', immutable: true }));
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1'); await new Promise<void>(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
});
beforeEach(() => { state.protected.mockReset().mockResolvedValue(false); state.limit.mockReset().mockResolvedValue(1); });
afterAll(async () => {
  await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
  if (path.dirname(path.resolve(state.directory)) !== path.resolve(os.tmpdir()) || !path.basename(state.directory).startsWith('submission-guard-')) throw new Error('Invalid temporary guard path');
  await fs.rm(state.directory, { recursive: true, force: true });
});

describe('public submission asset guard with the actual static middleware', () => {
  it('allows immutable public assets and checks encoded aliases against the same canonical ledger URL', async () => {
    const response = await fetch(`${base}/location-assets/${id}.webp`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('max-age=31536000');
    expect(response.headers.get('cache-control')).toContain('immutable');
    expect(state.protected).toHaveBeenCalledWith(`/location-assets/${id}.webp`);
    state.protected.mockResolvedValue(true);
    for (const suffix of [`${id}.webp`, `%31${id.slice(1)}.webp`, `${id}%2ewebp`]) {
      const blocked = await fetch(`${base}/location-assets/${suffix}`);
      expect(blocked.status).toBe(404); expect(blocked.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('does not send malformed or nonexistent UUID requests to SQL', async () => {
    for (const filename of ['bad.webp', `${id}.webp.php`, `${id.toUpperCase()}.webp`, '00000000-0000-0000-0000-000000000000.webp', `${id}%252ewebp`]) {
      const response = await fetch(`${base}/location-assets/${filename}`);
      expect(response.status).toBe(404); expect(response.headers.get('cache-control')).toBe('no-store');
    }
    expect(state.protected).not.toHaveBeenCalled();
  });

  it('fails closed with no-store when the ledger is unavailable', async () => {
    state.protected.mockRejectedValue(new Error('simulated ledger outage'));
    const logging = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await fetch(`${base}/location-assets/${id}.webp`);
      expect(response.status).toBe(500); expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.text()).not.toContain('inert test image');
    } finally { logging.mockRestore(); }
  });

  it('rejects IP/global excess and rate-limit outages before querying the asset ledger', async () => {
    state.limit.mockImplementation(async (_name: string, _script: string, keys: string[]) => keys[0].includes('location-asset-ip') ? 601 : 1);
    let response = await fetch(`${base}/location-assets/${id}.webp`);
    expect(response.status).toBe(429); expect(response.headers.get('cache-control')).toBe('no-store');
    state.limit.mockImplementation(async (_name: string, _script: string, keys: string[]) => keys[0].includes('location-asset-global') ? 6001 : 1);
    response = await fetch(`${base}/location-assets/${id}.webp`);
    expect(response.status).toBe(429);
    state.limit.mockRejectedValue(new Error('rate store unavailable'));
    response = await fetch(`${base}/location-assets/${id}.webp`);
    expect(response.status).toBe(503); expect(response.headers.get('cache-control')).toBe('no-store');
    expect(state.protected).not.toHaveBeenCalled();
  });
});
