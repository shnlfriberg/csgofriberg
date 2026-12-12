import { act, fireEvent, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useLocationSubmissionAvailability } from '../../src/api/runtimeConfig';

afterEach(() => vi.unstubAllGlobals());

describe('submission runtime availability', () => {
  it('starts closed and reads the server flag without PoW or an upload request', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ locationSubmissions: { enabled: true } }) });
    vi.stubGlobal('fetch', fetch);
    const { result } = renderHook(useLocationSubmissionAvailability);
    expect(result.current.enabled).toBe(false);
    await waitFor(() => expect(result.current.enabled).toBe(true));
    expect(fetch).toHaveBeenCalledWith('/api/runtime-config', expect.objectContaining({ credentials: 'include', cache: 'no-store' }));
    fetch.mockResolvedValue({ ok: true, json: async () => ({ locationSubmissions: { enabled: false } }) });
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(result.current.enabled).toBe(false));
  });

  it('fails closed on network failure and recovers only after a confirmed enabled response', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetch);
    const { result } = renderHook(useLocationSubmissionAvailability);
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.enabled).toBe(false);
    fetch.mockResolvedValue({ ok: true, json: async () => ({ locationSubmissions: { enabled: true } }) });
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.enabled).toBe(true));
    expect(result.current.failed).toBe(false);
  });

  it.each([{}, { locationSubmissions: { enabled: 'true' } }])('does not enable an absent or malformed flag', async data => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => data }));
    const { result } = renderHook(useLocationSubmissionAvailability);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.enabled).toBe(false);
  });

  it('deduplicates back-to-back visibilitychange and focus events', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ locationSubmissions: { enabled: true } }) });
    vi.stubGlobal('fetch', fetch);
    const { result } = renderHook(useLocationSubmissionAvailability);
    await waitFor(() => expect(result.current.enabled).toBe(true));
    expect(fetch).toHaveBeenCalledTimes(1);

    fireEvent(document, new Event('visibilitychange'));
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
