import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BarChart3, Play } from 'lucide-react';
import Badge from '../../../client/src/components/Badge';
import type { Column } from '../../../client/src/components/DataTable';
import Page from '../../../client/src/components/Page';
import StatsModeTabs from '../../../client/src/components/StatsModeTabs';
import StatsOverview, { type StatRows } from '../../../client/src/components/StatsOverview';
import StatsHistory, { StatsError } from '../../../client/src/components/StatsHistory';
import { useCareerStats } from '../../../client/src/components/useCareerStats';
import { api, errMsg } from '../../../client/src/api/client';
import { useAuth } from '../../../client/src/store/auth';
import TimelineReplay from './TimelineReplay';
import { Board } from './Board';
import { HANDS, MODES, modeLabel, type Game, type Hand, type Mode, type Summary, type SeriesRecord } from './types';
import { SeriesScore } from './SeriesScore';
type Stats = Summary & { modes: Record<string, number> };
interface Item {
  id: string;
  mode: Mode;
  rule?: number;
  hand?: Hand;
  scene: string;
  score: number | null;
  size: number;
  status: string;
  series?: SeriesRecord;
  finished_at: number | string;
}
export default function TimelineStats() {
  const { t, i18n } = useTranslation(),
    identity = useAuth((s) => String(s.user?.id ?? 'guest'));
  const [mode, setMode] = useState<Mode | ''>(''),
    [hand, setHand] = useState<Hand | ''>(''),
    [scene, setScene] = useState(''),
    [page, setPage] = useState(1);
  const filters = useMemo(() => ({
    variant: 'timeline-sort', mode: mode || undefined, hand: hand || undefined, scene: scene || undefined,
  }), [mode, hand, scene]);
  const stats = useCareerStats<Stats & { global: Stats }, Item>(filters, page);
  const [selected, setSelected] = useState(''),
    [detailRetry, setDetailRetry] = useState(0),
    [detailError, setDetailError] = useState(''),
    [detail, setDetail] = useState<Game | null>(null);
  useEffect(() => { setSelected(''); }, [filters, page, identity]);
  useEffect(() => {
    let active = true;
    setDetail(null);
    setDetailError('');
    if (selected)
      api
        .get('/stats/games/' + selected + '/replay', { params: { variant: 'timeline-sort' } })
        .then((r) => {
          if (active) setDetail(r.data);
        })
        .catch((e) => {
          if (active) setDetailError(errMsg(e));
        });
    return () => {
      active = false;
    };
  }, [selected, identity, detailRetry]);
  const description = (r: Item) => [t('timeline.' + r.scene), t(modeLabel(r.mode, r.rule)), t('timeline.handSize', { size: r.hand ?? r.size })].join(' · ');
  const result = (r: Item) => <Badge color={r.status === 'finished' ? 'green' : 'gray'}
    text={r.status === 'cancelled' ? t('timeline.cancelledGame') : r.score === null ? t('timeline.abandoned') : r.score + '/' + r.size} />;
  const series = (r: Item) => r.series && <SeriesScore series={r.series} names={r.series.names} side={r.series.side} />;
  const date = (r: Item) => new Date(Number(r.finished_at)).toLocaleString(i18n.language);
  const replayButton = (r: Item) => r.status === 'finished' && <button className="btn btn-ghost btn-sm stats-replay-button"
    onClick={() => setSelected(r.id)}><Play size={14} />{t('timeline.replay')}</button>;
  const columns: Column<Item>[] = [
    { key: 'mode', title: t('stats.mode'), render: r => <>{description(r)}{series(r)}</> },
    { key: 'result', title: t('stats.result'), render: result },
    { key: 'time', title: t('stats.time'), render: date },
    { key: 'replay', title: t('stats.replay'), render: replayButton },
  ];
  const scenes = ['practice', 'daily', 'friend'];
  function rows(value: Stats): StatRows {
    const result: StatRows = [[t('timeline.completed'), value.completed]];
    if (!scene) for (const key of scenes) result.push([t('timeline.' + key), value.modes[key] ?? 0]);
    result.push([t('timeline.perfect'), value.perfect], [t('timeline.abandoned'), value.abandoned]);
    for (const key of ['hitRate', 'perfectRate', 'pairRate'] as const)
      result.push([t('timeline.' + key), value.completed ? (value[key] * 100).toFixed(1) + '%' : '—']);
    return result;
  }
  return (
    <Page title={t('stats.title')} icon={<BarChart3 size={17} />} className="location-page">
      <div className="stats-content">
        <StatsModeTabs />
        <div className="cl-toolbar">
          <label>{t('timeline.hand')} <select value={hand} onChange={e => {
            setHand(HANDS.find(n => String(n) === e.target.value) ?? ''); setPage(1);
          }}>
            <option value="">{t('timeline.allHands')}</option>
            {HANDS.map(n => <option key={n} value={n}>{t('timeline.handSize', { size: n })}</option>)}
          </select></label>
          <label>{t('timeline.mode')} <select value={mode} onChange={e => { setMode(e.target.value as Mode | ''); setPage(1); }}>
            <option value="">{t('timeline.all')}</option>
            {MODES.map(m => <option key={m} value={m}>{t(modeLabel(m))}</option>)}
          </select></label>
          <label>{t('stats.mode')} <select value={scene} onChange={e => { setScene(e.target.value); setPage(1); }}>
            <option value="">{t('timeline.all')}</option>
            {scenes.map(s => <option key={s} value={s}>{t('timeline.' + s)}</option>)}
          </select></label>
        </div>
        <StatsError {...stats} />
        <StatsOverview personal={stats.summary && rows(stats.summary)} global={stats.summary && rows(stats.summary.global)}
          error={stats.error} note={t('timeline.statsNote')} />
        <StatsHistory {...stats} columns={columns} page={page} onPage={setPage} empty={t('timeline.empty')}
          mobile={r => <>
            <div className="stats-replay-mobile-heading"><strong>{description(r)}</strong>{result(r)}</div>
            {series(r)}
            <div className="stats-replay-mobile-footer"><time>{date(r)}</time>{replayButton(r)}</div>
          </>} />
      </div>
      {selected && <TimelineReplay close={() => setSelected('')}>
        {detailError ? <p role="alert">{detailError} <button className="btn" onClick={() => setDetailRetry(v => v + 1)}>{t('timeline.retry')}</button></p>
          : detail?.gameId === selected ? <Board key={selected} game={detail} identity={identity} busy={false} />
          : <p role="status">{t('common.loading')}</p>}
      </TimelineReplay>}
    </Page>
  );
}
