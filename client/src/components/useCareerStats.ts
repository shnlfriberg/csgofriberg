import { useEffect, useState } from 'react';
import { api, errMsg } from '../api/client';
import { ensureGuestSession, hasAuthHint } from '../api/session';
import i18n from '../i18n';

type Filters = Readonly<Record<string, string | number | undefined>>;
type Page<T> = { items: T[]; hasNext: boolean };
type Result<T> = { filters: Filters; data?: T; error?: string };

// Callers memoize filters and remount the list on identity changes. Changing pages
// only reloads replays. A late response never replaces a more recent selection.
export function useCareerStats<S extends { global: object }, T>(filters: Filters, page: number) {
  const [summary, setSummary] = useState<Result<S>>();
  const [list, setList] = useState<Result<Page<T>> & { page: number }>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    async function load() {
      if (!hasAuthHint()) await ensureGuestSession();
      if (!live) return;
      const { data } = await api.get<S>('/stats/me', { params: filters });
      if (!live) return;
      // A rolling upgrade can briefly serve the previous personal-only response.
      setSummary(data?.global ? { filters, data } : { filters, error: i18n.t('stats.loadFailed') });
    }
    load().catch(e => { if (live) setSummary({ filters, error: errMsg(e) }); });
    return () => { live = false; };
  }, [filters, attempt]);

  useEffect(() => {
    let live = true;
    async function load() {
      if (!hasAuthHint()) await ensureGuestSession();
      if (!live) return;
      const { data, headers } = await api.get<Page<T> | T[]>('/stats/replays', { params: { ...filters, page } });
      // Grid returns the pagination marker in a response header.
      const result = Array.isArray(data) ? { items: data, hasNext: headers['x-has-next'] === 'true' } : data;
      if (live) setList({ filters, page, data: result });
    }
    load().catch(e => { if (live) setList({ filters, page, error: errMsg(e) }); });
    return () => { live = false; };
  }, [filters, page, attempt]);

  const current = summary?.filters === filters ? summary : undefined;
  const history = list?.filters === filters && list.page === page ? list : undefined;
  function retry() {
    setSummary(undefined);
    setList(undefined);
    setAttempt(n => n + 1);
  }
  return {
    summary: current?.data, error: current?.error || history?.error, retry,
    items: history?.data?.items ?? [], hasNext: !!history?.data?.hasNext,
    loading: !history, listError: history?.error,
  };
}
