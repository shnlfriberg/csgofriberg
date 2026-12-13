import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AxiosAdapter, AxiosError, InternalAxiosRequestConfig } from 'axios';

const mocks = vi.hoisted(() => ({
  ensurePow: vi.fn().mockResolvedValue(undefined),
  createRegisterPow: vi.fn().mockResolvedValue({ id: 'pow-1', nonce: 'nonce-1' }),
  notePowExpiry: vi.fn(),
  hasAuthHint: vi.fn().mockReturnValue(true),
  refreshAuthenticatedSession: vi.fn(),
}));

vi.mock('../../src/api/pow', () => ({
  ensurePow: mocks.ensurePow,
  createRegisterPow: mocks.createRegisterPow,
  notePowExpiry: mocks.notePowExpiry,
}));

vi.mock('../../src/api/authSession', () => ({
  hasAuthHint: mocks.hasAuthHint,
  refreshAuthenticatedSession: mocks.refreshAuthenticatedSession,
}));

import { api } from '../../src/api/client';

function make401Error(config: InternalAxiosRequestConfig, code: 'AUTH_REQUIRED' | 'AUTH_EXPIRED'): AxiosError {
  const err = new Error('Unauthorized') as AxiosError;
  err.isAxiosError = true;
  err.config = config;
  err.response = {
    status: 401,
    statusText: 'Unauthorized',
    headers: {},
    config,
    data: { code },
  };
  return err;
}

describe('api client timeouts and 401 refresh guard', () => {
  const originalAdapter = api.defaults.adapter;

  beforeEach(() => {
    mocks.ensurePow.mockClear();
    mocks.notePowExpiry.mockClear();
    mocks.hasAuthHint.mockReturnValue(true);
    mocks.refreshAuthenticatedSession.mockReset();
  });

  afterEach(() => {
    api.defaults.adapter = originalAdapter;
  });

  it('configures a 15s default timeout on the shared axios instance', () => {
    expect(api.defaults.timeout).toBe(15_000);
  });

  it('throws the original 401 error without retrying when refreshAuthenticatedSession returns false', async () => {
    const adapter = vi.fn<AxiosAdapter>(async (config) => {
      throw make401Error(config, 'AUTH_EXPIRED');
    });
    api.defaults.adapter = adapter;
    mocks.refreshAuthenticatedSession.mockResolvedValue(false);

    await expect(api.get('/stats/me')).rejects.toMatchObject({
      isAxiosError: true,
      response: { status: 401, data: { code: 'AUTH_EXPIRED' } },
    });

    expect(mocks.refreshAuthenticatedSession).toHaveBeenCalledTimes(1);
    expect(adapter).toHaveBeenCalledTimes(1);
  });

  it('retries the request once when refreshAuthenticatedSession returns true', async () => {
    let calls = 0;
    const adapter = vi.fn<AxiosAdapter>(async (config) => {
      calls += 1;
      if (calls === 1) throw make401Error(config, 'AUTH_REQUIRED');
      return {
        data: { ok: true },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      };
    });
    api.defaults.adapter = adapter;
    mocks.refreshAuthenticatedSession.mockResolvedValue(true);

    const response = await api.get('/stats/me');
    expect(response.data).toEqual({ ok: true });
    expect(mocks.refreshAuthenticatedSession).toHaveBeenCalledTimes(1);
    expect(adapter).toHaveBeenCalledTimes(2);
  });

  it('does not retry more than once if the retried request also returns 401', async () => {
    const adapter = vi.fn<AxiosAdapter>(async (config) => {
      throw make401Error(config, 'AUTH_EXPIRED');
    });
    api.defaults.adapter = adapter;
    mocks.refreshAuthenticatedSession.mockResolvedValue(true);

    await expect(api.get('/stats/me')).rejects.toMatchObject({
      response: { status: 401, data: { code: 'AUTH_EXPIRED' } },
    });

    expect(mocks.refreshAuthenticatedSession).toHaveBeenCalledTimes(1);
    expect(adapter).toHaveBeenCalledTimes(2);
  });
});
