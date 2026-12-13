import { StrictMode } from 'react';
import { act, fireEvent, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useLocationSubmissionAvailability, useModeAvailability } from '../../src/api/runtimeConfig';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('submission runtime availability', () => {
  it('starts closed and reads the server flag without PoW or an upload request', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ locationSubmissions: { enabled: true } }) });
    vi.stubGlobal('fetch', fetch);
    const { result } = renderHook(useLocationSubmissionAvailability);
    expect(result.current.enabled).toBe(false);
    await waitFor(() => expect(result.current.enabled).toBe(true));
    expect(fetch).toHaveBeenCalledWith('/api/runtime-config', expect.objectContaining({ credentials: 'include', cache: 'no-store' }));
    fetch.mockResolvedValue({ ok: true, json: async () => ({ locationSubmissions: { enabled: false } }) });
    act(() => result.current.refresh());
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

  it('throttles startup focus and shares a later visible refresh across subscribers', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ locationSubmissions: { enabled: true } }) });
    vi.stubGlobal('fetch', fetch);
    const { result } = renderHook(() => ({
      submissions: useLocationSubmissionAvailability(),
      modes: useModeAvailability(),
    }), { wrapper: StrictMode });
    await waitFor(() => expect(result.current.submissions.enabled).toBe(true));
    fireEvent(window, new Event('focus'));
    fireEvent(document, new Event('visibilitychange'));
    expect(fetch).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(102_000);
    fetch.mockResolvedValue({ ok: true, json: async () => ({ locationSubmissions: { enabled: false } }) });
    fireEvent(document, new Event('visibilitychange'));
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(result.current.submissions.enabled).toBe(false));
    expect(result.current.modes.locationSubmissionsEnabled).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('joins a slow initial request even after the focus throttle expires', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    let resolveFetch!: (response: unknown) => void;
    const fetch = vi.fn(() => new Promise(resolve => { resolveFetch = resolve; }));
    vi.stubGlobal('fetch', fetch);
    const { result } = renderHook(useLocationSubmissionAvailability);
    clock.mockReturnValue(103_000);
    fireEvent(window, new Event('focus'));
    expect(fetch).toHaveBeenCalledTimes(1);
    resolveFetch({ ok: true, json: async () => ({ locationSubmissions: { enabled: true } }) });
    await waitFor(() => expect(result.current.enabled).toBe(true));
  });
});
