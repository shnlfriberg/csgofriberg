import { useEffect, useMemo, useState } from 'react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../../client/src/store/auth';
import { BarChart3, Play } from 'lucide-react';
import Badge from '../../../client/src/components/Badge';
import type { Column } from '../../../client/src/components/DataTable';
import Page from '../../../client/src/components/Page';
import StatsModeTabs from '../../../client/src/components/StatsModeTabs';
import StatsOverview, { type StatRows } from '../../../client/src/components/StatsOverview';
import StatsHistory, { StatsError } from '../../../client/src/components/StatsHistory';
import { useCareerStats } from '../../../client/src/components/useCareerStats';
import { api, errMsg } from '../../../client/src/api/client';
import { hasAuthHint, ensureGuestSession } from '../../../client/src/api/session';
import Board from './Board';
import { topicLabel, type Career, type Game, type RecordItem, type Scene } from './types';

type Stats = Record<Scene, Career[Scene] & { games: number }>;
const scenes = ['solo', 'match', 'friend'] as const;

function HistoryList({ owner }: { owner: string | number }) {
  const { t, i18n } = useTranslation();
  const [params, set] = useSearchParams();
  const scene = scenes.find(value => value === params.get('scene'));
  const n = Number(params.get('page'));
  const page = Number.isInteger(n) && n > 0 && n <= 10000 ? n : 1;
  const filters = useMemo(() => ({ variant: 'cs-chain', scene }), [scene]);
  const stats = useCareerStats<Stats & { global: Stats }, RecordItem>(filters, page);

  function change(key: 'scene' | 'page', value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key === 'scene') next.delete('page');
    set(next);
  }
  function rows(value: Stats): StatRows {
    const selected = scenes.filter(s => !scene || s === scene);
    const games = selected.reduce((count, key) => count + value[key].games, 0);
    const result: StatRows = [[t('chain.played'), games]];
    for (const key of selected) {
      const s = value[key];
      const label = (field: string) => (scene ? '' : t('chain.' + key) + ' · ') + t('chain.' + field);
      if (!scene) result.push([t('chain.' + key), s.games]);
      if (key === 'solo') {
        result.push([label('best'), s.played ? s.best : '—'], [label('full'), s.full]);
      } else {
        result.push([label('results'), [s.win, s.loss, s.draw].join('/')],
          [label('winRate'), s.played ? (s.winRate * 100).toFixed(1) + '%' : '—']);
      }
      result.push([label('average'), s.played ? s.average.toFixed(1) : '—']);
    }
    return result;
  }
  const describe = (r: RecordItem) => t('chain.' + r.scene) + ' · ' + topicLabel(t, r.topic);
  const result = (r: RecordItem) => <Badge text={t('chain.' + r.outcome)}
    color={r.outcome === 'win' || r.outcome === 'full' ? 'green' : 'gray'} />;
  const score = (r: RecordItem) => t('chain.score', { n: r.score });
  const date = (r: RecordItem) => new Date(r.created_at).toLocaleString(i18n.language);
  const replay = (r: RecordItem) => <Link className="btn btn-ghost btn-sm stats-replay-button"
    to={'?' + params} state={{ owner, replay: r.id }}><Play size={14} />{t('stats.replay')}</Link>;
  const columns: Column<RecordItem>[] = [
    { key: 'mode', title: t('stats.mode'), render: describe },
    { key: 'result', title: t('stats.result'), render: result },
    { key: 'score', title: t('chain.correctCount'), render: score },
    { key: 'time', title: t('common.startedAt'), render: date },
    { key: 'replay', title: t('stats.replay'), render: replay },
  ];
  return <>
    <div className="cl-toolbar">
      <label>{t('stats.mode')} <select value={scene ?? ''} onChange={e => change('scene', e.target.value)}>
        <option value="">{t('chain.all')}</option>
        {scenes.map(s => <option key={s} value={s}>{t('chain.' + s)}</option>)}
      </select></label>
    </div>
    <StatsError {...stats} />
    <StatsOverview personal={stats.summary && rows(stats.summary)} global={stats.summary && rows(stats.summary.global)}
      error={stats.error} note={t('chain.statsNote')} />
    <StatsHistory {...stats} columns={columns} page={page} onPage={p => change('page', String(p))}
      empty={t('chain.empty')} mobile={r => <>
        <div className="stats-replay-mobile-heading"><strong>{describe(r)}</strong>{result(r)}</div>
        <p>{score(r)}</p>
        <div className="stats-replay-mobile-footer"><time>{date(r)}</time>{replay(r)}</div>
      </>} />
    <Link className="btn btn-ghost" to="/entertainment/cs-chain">{t('chain.lobby')}</Link>
  </>;
}

function Replay({ id }: { id: string }) {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const [game, setGame] = useState<Game>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    setError('');
    async function load() {
      if (!hasAuthHint()) await ensureGuestSession();
      if (!live) return;
      const { data } = await api.get<Game>('/stats/games/' + id + '/replay?variant=cs-chain');
      if (live) setGame(data);
    }
    load().catch(e => { if (live) setError(errMsg(e)); });
    return () => { live = false; };
  }, [id, retry]);
  return <>
    <Link className="btn" to={'?' + params}>{t('chain.back')}</Link>
    <StatsError error={error} retry={() => setRetry(n => n + 1)} />
    {game ? <Board game={game} /> : !error && <p role="status">{t('common.loading')}</p>}
  </>;
}

export default function Stats() {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const { state } = useLocation();
  const owner = useAuth(s => s.user?.id ?? 'guest');
  const initialized = useAuth(s => s.initialized);
  if (!initialized && hasAuthHint()) return <p role="status">{t('common.loading')}</p>;
  if (params.has('replay')) {
    const clean = new URLSearchParams(params);
    clean.delete('replay');
    return <Navigate replace to={'?' + clean} state={{ owner, replay: params.get('replay') }} />;
  }
  const id = state?.owner === owner ? state.replay : null;
  return <Page title={t('stats.title')} icon={<BarChart3 size={17} />} className="location-page">
    <div className="stats-content">
      <StatsModeTabs />
      {id ? <Replay key={id} id={id} /> : <HistoryList owner={owner} />}
    </div>
  </Page>;
}
