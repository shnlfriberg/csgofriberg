import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api/client';

/** null = request failed (shown as unavailable), undefined = still loading. */
export interface AdminCounts {
  reports?: number | null;
  changes?: number | null;
  submissions?: number | null;
  /** Pending and conflicted card-link career reviews. */
  careers?: number | null;
  users?: number | null;
  players?: number | null;
  loadedAt?: number;
}

const REFRESH_MS = 120_000;
const COUNT_KEYS = ['reports', 'changes', 'submissions', 'careers', 'users', 'players'] as const;
type CountKey = (typeof COUNT_KEYS)[number];

function parseCount(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Lightweight totals for the sidebar badges and the dashboard. Reads the single cached
 * `/api/admin/counts` endpoint; refreshes on demand, every two minutes while the tab is visible,
 * and on visibility restoration after the refresh interval has elapsed.
 */
export function useAdminCounts() {
  const [counts, setCounts] = useState<AdminCounts>({});
  const [loading, setLoading] = useState(false);
  const alive = useRef(true);
  const inFlight = useRef(false);
  const lastAttemptAt = useRef(0);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    lastAttemptAt.current = Date.now();
    setLoading(true);
    try {
      const { data } = await api.get<Partial<Record<CountKey, unknown>>>('/admin/counts');
      if (!alive.current) return;
      const next: AdminCounts = { loadedAt: Date.now() };
      for (const key of COUNT_KEYS) {
        next[key] = parseCount(data?.[key]);
      }
      setCounts(next);
    } catch {
      if (!alive.current) return;
      const failed: AdminCounts = { loadedAt: Date.now() };
      for (const key of COUNT_KEYS) {
        failed[key] = null;
      }
      setCounts(failed);
    } finally {
      inFlight.current = false;
      if (alive.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, REFRESH_MS);
    const onVisibilityChange = () => {
      if (!document.hidden && Date.now() - lastAttemptAt.current >= REFRESH_MS) {
        void refresh();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      alive.current = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [refresh]);

  return { counts, loading, refresh };
}
