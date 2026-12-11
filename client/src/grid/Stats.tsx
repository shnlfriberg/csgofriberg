import { useEffect, useState } from 'react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '../store/auth';
import { useTranslation } from 'react-i18next';
import { BarChart3, ChevronLeft, ChevronRight, History, ListFilter, Play } from 'lucide-react';
import { api, errMsg } from '../api/client';
import { ensureGuestSession, hasAuthHint } from '../api/session';
import Badge from '../components/Badge';
import DataTable, { type Column } from '../components/DataTable';
import OptionGroup from '../components/OptionGroup';
import Page from '../components/Page';
import StatsModeTabs from '../components/StatsModeTabs';
import Board from './Board';
import CareerSummary from './CareerSummary';
import { gridDifficulty } from './Difficulty';
import type { GridRecord as Result, Summary } from './types';
import './grid.css';

type Records = { summary: Summary; rows: Result[]; hasNext: boolean };

function HistoryList() {
  const { t, i18n } = useTranslation(), [params, setParams] = useSearchParams();
  const owner = useAuth(s => s.user?.id ?? 'guest');
  const level = params.get('difficulty'), difficulty = level === 'beginner' || level === 'normal' ? level : 'all';
  const scene = params.get('mode'), mode = scene === 'daily' || scene === 'practice' ? scene : 'all';
  const requestedPage = Number(params.get('page'));
  const page = Number.isInteger(requestedPage) && requestedPage > 0 && requestedPage <= 10000 ? requestedPage : 1;
  const query = new URLSearchParams({ variant: 'grid', difficulty });
  if (mode !== 'all') query.set('mode', mode);
  const filterQuery = query.toString(), listQuery = filterQuery + '&page=' + page;
  const [result, setResult] = useState<{ key: string; data?: Records; error?: string }>();
  const [retry, setRetry] = useState(0);
  const current = result?.key === listQuery ? result : undefined;
  const data = current?.data, error = current?.error, loading = !current;
  useEffect(() => {
    let live = true;
    async function load() {
      if (!hasAuthHint()) await ensureGuestSession();
      if (!live) return;
      const [stats, list] = await Promise.all([
        api.get<Summary>('/stats/me?' + filterQuery),
        api.get<Result[]>('/stats/replays?' + listQuery),
      ]);
      if (live) setResult({ key: listQuery, data: {
        summary: stats.data, rows: list.data, hasNext: list.headers['x-has-next'] === 'true',
      } });
    }
    load().catch(e => { if (live) setResult({ key: listQuery, error: errMsg(e) }); });
    return () => { live = false; };
  }, [filterQuery, listQuery, retry]);

  function select(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value === 'all') next.delete(key);
    else next.set(key, value);
    if (key !== 'page') next.delete('page');
    setParams(next);
  }
  const describe = (r: Result) => t('grid.' + r.mode) + ' · ' + t('grid.' + r.difficulty);
  const date = (r: Result) => new Date(Number(r.created_at)).toLocaleString(i18n.language);
  const score = (r: Result) => <Badge color={r.score === 9 ? 'green' : 'gray'} text={r.score + '/9'} />;
  const replay = (r: Result) => {
    return <Link className="btn btn-ghost btn-sm stats-replay-button" to={'?' + params}
      state={{ owner, replay: r.id }}><Play size={14} />{t('grid.replay')}</Link>;
  };
  const columns: Column<Result>[] = [
    { key: 'mode', title: t('stats.mode'), render: describe },
    { key: 'score', title: t('stats.result'), render: score },
    { key: 'date', title: t('grid.started'), render: date },
    { key: 'replay', title: t('stats.replay'), render: replay },
  ];
  return <Page title={t('grid.career')} icon={<BarChart3 size={17} />}>
    <div className="stats-content">
      <StatsModeTabs />
      <div className="stats-overview-grid">
        <section className="card"><h3><BarChart3 size={17} />{t('stats.personal')}</h3>
          {data && <>
            <CareerSummary value={data.summary.personal} />
            {mode !== 'practice' && <dl className="player-stats-list">
              <div><dt>{t('grid.daily')} · {t('grid.days')}</dt><dd>{data.summary.days}</dd></div>
              {difficulty !== 'all' && (['streak', 'best'] as const).map(key => <div key={key}><dt>{t('grid.' + key)}</dt><dd>{data.summary[key]}</dd></div>)}
            </dl>}
          </>}
          {loading && <p role="status">{t('common.loading')}</p>}
          {error && <p role="alert">{error} <button className="btn" onClick={() => { setResult(undefined); setRetry(n => n + 1); }}>{t('grid.retry')}</button></p>}
        </section>
        <section className="card"><h3><ListFilter size={17} />{t('timeline.recordFilters')}</h3>
          <OptionGroup label={t('grid.difficulty')} options={['all', 'beginner', 'normal'] as const}
            value={difficulty} onChange={v => select('difficulty', v)} format={v => t(v === 'all' ? 'timeline.all' : 'grid.' + v)} />
          <OptionGroup label={t('stats.mode')} options={['all', 'practice', 'daily'] as const}
            value={mode} onChange={v => select('mode', v)} format={v => t(v === 'all' ? 'timeline.all' : 'grid.' + v)} />
        </section>
      </div>
      <section className="card stats-recent-card"><h3><History size={17} />{t('stats.personalReplays')}</h3>
        {!error && <>
          <div className="stats-replay-desktop-list"><DataTable columns={columns} rows={data?.rows ?? []}
            rowKey={r => r.id} loading={loading} empty={t('grid.noResults')} /></div>
          <div className="stats-replay-mobile-list">
            {data?.rows.map(r => <article key={r.id} className="stats-replay-mobile-item">
              <div className="stats-replay-mobile-heading"><strong>{describe(r)}</strong>{score(r)}</div>
              <div className="stats-replay-mobile-footer"><time>{date(r)}</time>{replay(r)}</div>
            </article>)}
            {!data?.rows.length && <p className="muted">{t(loading ? 'common.loading' : 'grid.noResults')}</p>}
          </div>
        </>}
        <div className="stats-pagination">
          <button className="btn btn-ghost" aria-label={t('grid.prev')} disabled={page === 1 || loading}
            onClick={() => select('page', String(page - 1))}><ChevronLeft size={17} /></button>
          <span>{t('common.page', { page })}</span>
          <button className="btn btn-ghost" aria-label={t('grid.more')} disabled={!data?.hasNext || page >= 10000}
            onClick={() => select('page', String(page + 1))}><ChevronRight size={17} /></button>
        </div>
      </section>
    </div>
  </Page>;
}

export default function GridStats() {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const { state } = useLocation(), owner = useAuth(s => s.user?.id ?? 'guest');
  const initialized = useAuth(s => s.initialized);
  if (!initialized && hasAuthHint()) return <p role="status">{t('common.loading')}</p>;
  const back = new URLSearchParams(params);
  back.delete('replay');
  if (params.has('replay')) return <Navigate replace to={'?' + back} state={{ owner, replay: params.get('replay') }} />;
  const replay = state?.owner === owner ? state.replay : null;
  if (!replay) return <HistoryList />;
  return <Board key={replay} replay={replay} backTo={'/stats?' + back} gameId={null} day={null}
    difficulty={gridDifficulty(params.get('difficulty'))} scene="practice" />;
}
