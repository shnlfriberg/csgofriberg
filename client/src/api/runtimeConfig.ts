import { useCallback, useEffect, useState } from 'react';
import type { RuntimeConfigResponse, RuntimeModeAvailability } from '@friberg/shared-core';

export type { RuntimeConfigResponse, RuntimeModeAvailability };

const CACHE_TTL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 10_000;
const REFRESH_THROTTLE_MS = 2_000;

interface CacheEntry {
  data: RuntimeConfigResponse;
  expiresAt: number;
  fetcher: typeof fetch;
}

interface InFlightEntry {
  token: object;
  promise: Promise<RuntimeConfigResponse>;
  fetcher: typeof fetch;
}

let cachedEntry: CacheEntry | null = null;
let inFlight: InFlightEntry | null = null;

function normalizeRuntimeConfig(raw: unknown): RuntimeConfigResponse {
  const data = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawLocation = data.locationSubmissions && typeof data.locationSubmissions === 'object'
    ? (data.locationSubmissions as Record<string, unknown>)
    : null;
  const rawGeetest = data.geetest && typeof data.geetest === 'object'
    ? (data.geetest as Record<string, unknown>)
    : null;
  const rawFeatures = data.features && typeof data.features === 'object'
    ? (data.features as Record<string, unknown>)
    : null;
  const rawModes = data.modes && typeof data.modes === 'object'
    ? (data.modes as Record<string, unknown>)
    : null;
  const rawTimeline = rawModes?.timeline && typeof rawModes.timeline === 'object'
    ? (rawModes.timeline as Record<string, unknown>)
    : null;
  const rawCardLink = rawModes?.cardLink && typeof rawModes.cardLink === 'object'
    ? (rawModes.cardLink as Record<string, unknown>)
    : null;
  const rawScenes = rawCardLink?.scenes && typeof rawCardLink.scenes === 'object'
    ? (rawCardLink.scenes as Record<string, unknown>)
    : null;

  const locationSubmissionsEnabled = rawLocation?.enabled === true
    || (rawLocation === null && rawModes?.locationSubmissions === true);
  const geetestEnabled = rawGeetest?.enabled === true;
  const geetestCaptchaId = typeof rawGeetest?.captchaId === 'string' ? rawGeetest.captchaId : undefined;
  const leaderboardEnabled = rawFeatures?.leaderboard !== false && rawModes?.leaderboard !== false;

  return {
    locationSubmissions: { enabled: locationSubmissionsEnabled },
    geetest: geetestEnabled
      ? { enabled: true, ...(geetestCaptchaId !== undefined ? { captchaId: geetestCaptchaId } : {}) }
      : { enabled: false },
    features: { leaderboard: leaderboardEnabled },
    modes: {
      leaderboard: rawModes?.leaderboard !== undefined ? rawModes.leaderboard === true : leaderboardEnabled,
      locationSubmissions: rawModes?.locationSubmissions !== undefined
        ? rawModes.locationSubmissions === true
        : locationSubmissionsEnabled,
      timeline: {
        entry: rawTimeline?.entry !== false,
        newGames: rawTimeline?.newGames !== false,
      },
      cardLink: {
        enabled: rawCardLink?.enabled === true,
        scenes: {
          practice: rawScenes?.practice !== false,
          daily: rawScenes?.daily !== false,
          friend: rawScenes?.friend !== false,
          ranked: rawScenes?.ranked !== false,
        },
      },
    },
  };
}

/** Clears module-level runtime-config cache & single-flight state (for tests). */
export function resetRuntimeConfigCache(): void {
  cachedEntry = null;
  inFlight = null;
}

/**
 * Fetches `/api/runtime-config` with short-TTL caching and single-flight deduplication
 * so multiple callers share one network request.
 */
export function fetchRuntimeConfig(options?: { force?: boolean }): Promise<RuntimeConfigResponse> {
  const force = options?.force === true;
  const fetcher = globalThis.fetch;
  const now = Date.now();

  if (!force && cachedEntry && cachedEntry.fetcher === fetcher && cachedEntry.expiresAt > now) {
    return Promise.resolve(cachedEntry.data);
  }

  if (!force && inFlight && inFlight.fetcher === fetcher) {
    return inFlight.promise;
  }

  const token = {};
  const controller = new AbortController();
  const timeout = globalThis.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let settled = false;

  const promise = (async () => {
    try {
      const response = await fetcher('/api/runtime-config', {
        credentials: 'include',
        cache: 'no-store',
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) throw new Error('RUNTIME_CONFIG_UNAVAILABLE');
      const normalized = normalizeRuntimeConfig(await response.json());
      if (inFlight?.token === token) {
        cachedEntry = { data: normalized, expiresAt: Date.now() + CACHE_TTL_MS, fetcher };
      }
      return normalized;
    } catch (error) {
      if (force && (!settled || inFlight?.token === token)) {
        cachedEntry = null;
      }
      throw error;
    } finally {
      settled = true;
      globalThis.clearTimeout(timeout);
      if (inFlight?.token === token) {
        inFlight = null;
      }
    }
  })();

  if (!settled) {
    inFlight = { token, promise, fetcher };
  }
  return promise;
}

export interface UseRuntimeConfigResult {
  data: RuntimeConfigResponse | null;
  loading: boolean;
  failed: boolean;
  refresh: () => void;
}

export function useRuntimeConfig(): UseRuntimeConfigResult {
  const [state, setState] = useState<{
    data: RuntimeConfigResponse | null;
    loading: boolean;
    failed: boolean;
  }>({ data: null, loading: true, failed: false });
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    let alive = true;
    void fetchRuntimeConfig({ force: revision > 0 })
      .then((data) => {
        if (alive) setState({ data, loading: false, failed: false });
      })
      .catch(() => {
        if (alive) setState({ data: null, loading: false, failed: true });
      });
    return () => {
      alive = false;
    };
  }, [revision]);

  useEffect(() => {
    let lastTriggeredAt = 0;
    const visibleRefresh = () => {
      if (document.hidden || document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastTriggeredAt < REFRESH_THROTTLE_MS) return;
      lastTriggeredAt = now;
      refresh();
    };
    const timer = window.setInterval(visibleRefresh, 60_000);
    window.addEventListener('focus', visibleRefresh);
    document.addEventListener('visibilitychange', visibleRefresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', visibleRefresh);
      document.removeEventListener('visibilitychange', visibleRefresh);
    };
  }, [refresh]);

  return { ...state, refresh };
}

/** Fail closed until the server confirms that new submissions are open. */
export function useLocationSubmissionAvailability() {
  const { data, loading, failed, refresh } = useRuntimeConfig();
  return {
    enabled: data?.locationSubmissions.enabled === true,
    loading,
    failed,
    refresh,
  };
}

export interface ModeAvailability {
  timelineEntry: boolean;
  timelineNewGames: boolean;
  cardLinkEnabled: boolean;
  leaderboardEnabled: boolean;
  locationSubmissionsEnabled: boolean;
  loading: boolean;
  failed: boolean;
  refresh: () => void;
}

export function useModeAvailability(): ModeAvailability {
  const { data, loading, failed, refresh } = useRuntimeConfig();
  return {
    timelineEntry: data ? data.modes.timeline.entry : true,
    timelineNewGames: data ? data.modes.timeline.newGames : true,
    cardLinkEnabled: data?.modes.cardLink.enabled === true,
    leaderboardEnabled: data ? data.modes.leaderboard : true,
    locationSubmissionsEnabled: data?.modes.locationSubmissions === true,
    loading,
    failed,
    refresh,
  };
}
