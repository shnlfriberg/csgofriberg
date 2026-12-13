import { useMemo } from 'react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../../client/src/store/auth';
import { useTranslation } from 'react-i18next';
import { BarChart3, Play } from 'lucide-react';
import Badge from '../../../client/src/components/Badge';
import type { Column } from '../../../client/src/components/DataTable';
import Page from '../../../client/src/components/Page';
import StatsModeTabs from '../../../client/src/components/StatsModeTabs';
import StatsOverview, { type StatRows } from '../../../client/src/components/StatsOverview';
import StatsHistory, { StatsError } from '../../../client/src/components/StatsHistory';
import { useCareerStats } from '../../../client/src/components/useCareerStats';
import { hasAuthHint } from '../../../client/src/api/session';
import Board from './Board';
import { gridDifficulty } from './Difficulty';
import type { GridRecord as Result, Summary, Career } from './types';
import './grid.css';

type Stats = Summary & { global: Career & Pick<Summary, 'totals'> };

function HistoryList() {
  const { t, i18n } = useTranslation(), [params, setParams] = useSearchParams();
  const owner = useAuth(s => s.user?.id ?? 'guest');
  const level = params.get('difficulty'), difficulty = level === 'beginner' || level === 'normal' ? level : 'all';
  const scene = params.get('mode'), mode = scene === 'daily' || scene === 'practice' ? scene : 'all';
  const requestedPage = Number(params.get('page'));
  const page = Number.isInteger(requestedPage) && requestedPage > 0 && requestedPage <= 10000 ? requestedPage : 1;
  const filters = useMemo(() => ({
    variant: 'grid', difficulty, mode: mode === 'all' ? undefined : mode,
  }), [difficulty, mode]);
  const stats = useCareerStats<Stats, Result>(filters, page);
  const data = stats.summary;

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
  function rows(value: Career, totals: Summary['totals'], personal?: Summary): StatRows {
    const result: StatRows = [[t('grid.played'), value.played]];
    if (mode === 'all') for (const m of ['practice', 'daily'])
      result.push([t('grid.' + m), totals.find(row => row.mode === m)?.played ?? 0]);
    result.push(
      [t('grid.perfect'), value.perfect],
      [t('common.perfectRate'), value.played ? (100 * value.perfect / value.played).toFixed(1) + '%' : '—'],
      [t('grid.avg'), value.played ? value.average.toFixed(1) + '/9' : '—'],
      [t('grid.bestScore'), value.played ? value.best + '/9' : '—'],
    );
    if (personal && mode !== 'practice') {
      result.push([t('grid.daily') + ' · ' + t('grid.days'), personal.days]);
      if (difficulty !== 'all') result.push([t('grid.streak'), personal.streak], [t('grid.best'), personal.best]);
    }
    return result;
  }
  return <Page title={t('stats.title')} icon={<BarChart3 size={17} />} className="location-page">
    <div className="stats-content">
      <StatsModeTabs />
      <div className="cl-toolbar">
        <label>{t('grid.difficulty')} <select value={difficulty} onChange={e => select('difficulty', e.target.value)}>
          <option value="all">{t('common.allOptions')}</option>
          {['beginner', 'normal'].map(v => <option key={v} value={v}>{t('grid.' + v)}</option>)}
        </select></label>
        <label>{t('stats.mode')} <select value={mode} onChange={e => select('mode', e.target.value)}>
          <option value="all">{t('common.allOptions')}</option>
          {['practice', 'daily'].map(v => <option key={v} value={v}>{t('grid.' + v)}</option>)}
        </select></label>
      </div>
      <StatsError {...stats} />
      <StatsOverview personal={data && rows(data.personal, data.totals, data)}
        global={data && rows(data.global, data.global.totals)} error={stats.error} note={t('grid.statsNote')} />
      <StatsHistory {...stats} columns={columns} page={page} onPage={n => select('page', String(n))}
        empty={t('grid.noResults')} mobile={r => <>
          <div className="stats-replay-mobile-heading"><strong>{describe(r)}</strong>{score(r)}</div>
          <div className="stats-replay-mobile-footer"><time>{date(r)}</time>{replay(r)}</div>
        </>} />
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
