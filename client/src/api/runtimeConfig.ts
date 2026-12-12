import { useCallback, useEffect, useState } from 'react';

interface SubmissionAvailability {
  enabled: boolean;
  loading: boolean;
  failed: boolean;
}

const REFRESH_THROTTLE_MS = 2_000;

/** Fail closed until the server confirms that new submissions are open. */
export function useLocationSubmissionAvailability() {
  const [state, setState] = useState<SubmissionAvailability>({ enabled: false, loading: true, failed: false });
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10_000);
    void fetch('/api/runtime-config', { credentials: 'include', cache: 'no-store', signal: controller.signal,
      headers: { Accept: 'application/json' } }).then(async response => {
      if (!response.ok) throw new Error('RUNTIME_CONFIG_UNAVAILABLE');
      const data = await response.json() as { locationSubmissions?: { enabled?: unknown } };
      if (alive) setState({ enabled: data.locationSubmissions?.enabled === true, loading: false, failed: false });
    }).catch(() => {
      if (alive) setState({ enabled: false, loading: false, failed: true });
    }).finally(() => window.clearTimeout(timeout));
    return () => { alive = false; window.clearTimeout(timeout); controller.abort(); };
  }, [revision]);
  useEffect(() => {
    let lastTriggeredAt = 0;
    const visibleRefresh = () => {
      if (document.visibilityState === 'hidden') return;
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
