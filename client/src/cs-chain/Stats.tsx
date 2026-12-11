import { useEffect, useState } from 'react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '../store/auth';
import { useTranslation } from 'react-i18next';
import Page from '../components/Page';
import StatsModeTabs from '../components/StatsModeTabs';
import { api, errMsg } from '../api/client';
import { hasAuthHint, ensureGuestSession } from '../api/session';
import Board from './Board';
import { topicLabel, type Career, type Game, type RecordItem, type Scene } from './types';

import { CareerSummary } from './CareerSummary';
export default function Stats() {
  const { t, i18n } = useTranslation(),
    [params, set] = useSearchParams(),
    { state } = useLocation(),
    owner = useAuth(s => s.user?.id ?? 'guest'),
    initialized = useAuth(s => s.initialized),
    scene = params.get('scene') as Scene | null,
    pg = Math.max(1, Number(params.get('page')) || 1),
    id = state?.owner === owner ? state.replay : null;
  const [stats, setStats] = useState<Career | null>(null),
    [list, setList] = useState<{ items: RecordItem[]; hasNext: boolean } | null>(null),
    [g, setGame] = useState<Game | null>(null),
    [err, setErr] = useState(''),
    [retry, setRetry] = useState(0);
  useEffect(() => {
    if ((!initialized && hasAuthHint()) || params.has('replay')) return;
    let live = true;
    setErr('');
    setGame(null);
    setStats(null);
    setList(null);
    void (async () => {
      if (!hasAuthHint()) await ensureGuestSession();
      if (id) {
        const { data } = await api.get<Game>('/stats/games/' + id + '/replay?variant=cs-chain');
        if (live) setGame(data);
        return;
      }
      const options = { params: { variant: 'cs-chain', scene: scene || undefined, page: pg } };
      const [summary, rows] = await Promise.all([
        api.get('/stats/me', options),
        api.get('/stats/replays', options),
      ]);
      if (live) {
        setStats(summary.data);
        setList(rows.data);
      }
    })().catch((e) => {
      if (live) setErr(errMsg(e));
    });
    return () => {
      live = false;
    };
  }, [pg, scene, id, retry, initialized, params]);
  function change(k: string, v: string | null) {
    const q = new URLSearchParams(params);
    if (k === 'replay') {
      q.delete(k);
      set(q, { state: v ? { owner, replay: v } : null });
      return;
    }
    if (v) q.set(k, v);
    else q.delete(k);
    if (k === 'scene') q.delete('page');
    set(q);
  }
  if (!initialized && hasAuthHint()) return <p role="status">{t('common.loading')}</p>;
  if (params.has('replay')) {
    const clean = new URLSearchParams(params);
    clean.delete('replay');
    return <Navigate replace to={'?' + clean} state={{ owner, replay: params.get('replay') }} />;
  }
  return (
    <Page title={t('chain.career')}>
      <div className="stats-content">
        <StatsModeTabs />
        {err && (
          <p role="alert">
            {err}{' '}
            <button className="btn btn-ghost" onClick={() => setRetry((n) => n + 1)}>
              {t('grid.retry')}
            </button>
          </p>
        )}
        {!err && (id ? !g : !list) && <p role="status">{t('common.loading')}</p>}
        {id ? (
          <>
            <button className="btn" onClick={() => change('replay', null)}>
              {t('chain.back')}
            </button>
            {g && <Board game={g} />}
          </>
        ) : (
          <div className="chain-stats">
            <div className="chain-actions">
              {(['all', 'solo', 'match', 'friend'] as const).map((s) => (
                <button
                  key={s}
                  className={'btn ' + ((scene || 'all') === s ? 'active' : 'btn-ghost')}
                  onClick={() => change('scene', s === 'all' ? null : s)}
                >
                  {t('chain.' + s)}
                </button>
              ))}
            </div>
            {stats && (
              <section className="card">
                <CareerSummary value={stats} filter={scene ?? undefined} />
              </section>
            )}
            <section className="card chain-history">
              <h3>{t('chain.recent')}</h3>
              <ol>
                {list?.items.map((r) => (
                  <li key={r.id}>
                    <button className="btn btn-ghost" onClick={() => change('replay', r.id)}>
                      {topicLabel(t, r.topic)} · {t('chain.' + r.scene)} · {t('chain.' + r.outcome)} ·{' '}
                      {t('chain.score', { n: r.score })}
                    </button>
                    <small>{new Date(r.created_at).toLocaleDateString(i18n.language)}</small>
                  </li>
                ))}
              </ol>
              {list && !list.items.length && <p>{t('chain.empty')}</p>}
              <div className="chain-actions">
                <button className="btn" disabled={pg <= 1} onClick={() => change('page', String(pg - 1))}>
                  {t('chain.prev')}
                </button>
                {pg}
                <button
                  className="btn"
                  disabled={!list?.hasNext}
                  onClick={() => change('page', String(pg + 1))}
                >
                  {t('chain.next')}
                </button>
              </div>
            </section>
            <Link to="/entertainment/cs-chain">{t('chain.lobby')}</Link>
          </div>
        )}
      </div>
    </Page>
  );
}
