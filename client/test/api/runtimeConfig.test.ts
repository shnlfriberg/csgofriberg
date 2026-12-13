import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeConfigResponse } from '@friberg/shared-core';
import {
  fetchRuntimeConfig,
  resetRuntimeConfigCache,
  useLocationSubmissionAvailability,
  useModeAvailability,
} from '../../src/api/runtimeConfig';

function makePayload(overrides?: Partial<RuntimeConfigResponse>): RuntimeConfigResponse {
  return {
    locationSubmissions: { enabled: true },
    geetest: { enabled: false },
    features: { leaderboard: true },
    modes: {
      leaderboard: true,
      locationSubmissions: true,
      timeline: { entry: true, newGames: true },
      cardLink: {
        enabled: true,
        scenes: { practice: true, daily: true, friend: true, ranked: true },
      },
    },
    ...overrides,
  };
}

beforeEach(() => {
  resetRuntimeConfigCache();
});

afterEach(() => {
  resetRuntimeConfigCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('runtimeConfig client cache & hooks', () => {
  it('deduplicates concurrent fetchRuntimeConfig calls via single-flight promise', async () => {
    let resolveFetch!: (value: unknown) => void;
    const fetchMock = vi.fn().mockImplementation(
      () => new Promise((resolve) => { resolveFetch = resolve; }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const p1 = fetchRuntimeConfig();
    const p2 = fetchRuntimeConfig();
    const p3 = fetchRuntimeConfig();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch({ ok: true, json: async () => makePayload() });
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual(r2);
    expect(r2).toEqual(r3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/runtime-config',
      expect.objectContaining({
        credentials: 'include',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      }),
    );
  });

  it('caches responses within TTL and re-fetches after TTL expiry or force: true', async () => {
    let now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => makePayload({ features: { leaderboard: true } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => makePayload({
          features: { leaderboard: false },
          modes: {
            leaderboard: false,
            locationSubmissions: false,
            timeline: { entry: false, newGames: false },
            cardLink: {
              enabled: false,
              scenes: { practice: true, daily: true, friend: true, ranked: false },
            },
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => makePayload({ locationSubmissions: { enabled: false } }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const first = await fetchRuntimeConfig();
    expect(first.features.leaderboard).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Within 15s TTL -> hits cache without another fetch
    now += 10_000;
    const cached = await fetchRuntimeConfig();
    expect(cached).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // force: true -> bypasses TTL cache immediately
    const forced = await fetchRuntimeConfig({ force: true });
    expect(forced.features.leaderboard).toBe(false);
    expect(forced.modes.timeline.entry).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Advance past 15s TTL -> cache expires and fetches fresh snapshot
    now += 16_000;
    const expired = await fetchRuntimeConfig();
    expect(expired.locationSubmissions.enabled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps useLocationSubmissionAvailability fail-closed on initial state and errors', async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new Error('network down'));
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(useLocationSubmissionAvailability);
    expect(result.current.enabled).toBe(false);
    expect(result.current.loading).toBe(true);

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.failed).toBe(true);
    expect(result.current.enabled).toBe(false);

    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => makePayload({ locationSubmissions: { enabled: true } }),
    });
    act(() => result.current.refresh());

    await waitFor(() => expect(result.current.enabled).toBe(true));
    expect(result.current.failed).toBe(false);
  });

  it('reads modes.timeline.entry and other mode flags via useModeAvailability and shares single-flight fetch', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => makePayload({
        locationSubmissions: { enabled: false },
        features: { leaderboard: false },
        modes: {
          leaderboard: false,
          locationSubmissions: false,
          timeline: { entry: false, newGames: true },
          cardLink: {
            enabled: true,
            scenes: { practice: true, daily: false, friend: true, ranked: false },
          },
        },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => ({
      modes: useModeAvailability(),
      submissions: useLocationSubmissionAvailability(),
    }));

    // Before server responds: timelineEntry defaults to true, submissions fail closed
    expect(result.current.modes.timelineEntry).toBe(true);
    expect(result.current.modes.locationSubmissionsEnabled).toBe(false);
    expect(result.current.submissions.enabled).toBe(false);

    await waitFor(() => expect(result.current.modes.loading).toBe(false));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.modes.timelineEntry).toBe(false);
    expect(result.current.modes.timelineNewGames).toBe(true);
    expect(result.current.modes.cardLinkEnabled).toBe(true);
    expect(result.current.modes.leaderboardEnabled).toBe(false);
    expect(result.current.modes.locationSubmissionsEnabled).toBe(false);
    expect(result.current.submissions.enabled).toBe(false);
  });
});
