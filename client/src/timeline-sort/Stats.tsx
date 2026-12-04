import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BarChart3, ChevronLeft, ChevronRight, History, ListFilter, Play } from 'lucide-react';
import Badge from '../components/Badge';
import DataTable, { type Column } from '../components/DataTable';
import OptionGroup from '../components/OptionGroup';
import Page from '../components/Page';
import StatsModeTabs from '../components/StatsModeTabs';
import { api, errMsg } from '../api/client';
import { useAuth } from '../store/auth';
import TimelineReplay from './TimelineReplay';
import { Board } from './Board';
import { SummaryList } from './SummaryList';
import { HANDS, MODES, modeLabel, type Game, type Hand, type Mode, type Summary, type SeriesRecord } from './types';
import { SeriesScore } from './SeriesScore';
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
    [page, setPage] = useState(1),
    [retry, setRetry] = useState(0);
  const [summary, setSummary] = useState<Summary | null>(null),
    [items, setItems] = useState<Item[]>([]),
    [next, setNext] = useState(false);
  const [selected, setSelected] = useState(''),
    [detailRetry, setDetailRetry] = useState(0),
    [detailError, setDetailError] = useState(''),
    [detail, setDetail] = useState<Game | null>(null),
    [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const params = { variant: 'timeline-sort', mode: mode || undefined, scene: scene || undefined, hand: hand || undefined };
    setSummary(null);
    setItems([]);
    setNext(false);
    setSelected('');
    setError('');
    Promise.all([
      api.get('/stats/me', { params }),
      api.get('/stats/replays', { params: { ...params, page } }),
    ])
      .then(([s, r]) => {
        if (active) {
          setSummary(s.data);
          setItems(r.data.items);
          setNext(r.data.hasNext);
        }
      })
      .catch((e) => {
        if (active) setError(errMsg(e));
      });
    return () => {
      active = false;
    };
  }, [mode, hand, scene, page, retry, identity]);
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
  const loading = !summary && !error;
  return (
    <Page title={t('stats.title')} icon={<BarChart3 size={17} />}>
      <div className="stats-content">
        <StatsModeTabs />
        {error && <div role="alert" className="stats-error">{error} <button className="btn" onClick={() => setRetry(v => v + 1)}>{t('timeline.retry')}</button></div>}
        <div className="stats-overview-grid ts-history-overview">
          <section className="card">
            <h3><BarChart3 size={17} />{t('stats.personal')}</h3>
            {summary ? <SummaryList value={summary} /> : <p className="muted" role="status">{t(loading ? 'common.loading' : 'stats.loadFailed')}</p>}
          </section>
          <section className="card">
            <h3><ListFilter size={17} />{t('timeline.recordFilters')}</h3>
            <div className="ts-history-filters">
              <OptionGroup label={t('timeline.hand')} options={['', ...HANDS] as const} value={hand}
                format={n => n ? t('timeline.handSize', { size: n }) : t('timeline.allHands')}
                onChange={n => { setHand(n); setPage(1); }} />
              <OptionGroup label={t('timeline.mode')} options={['', ...MODES] as const} value={mode}
                format={m => t(m ? modeLabel(m) : 'timeline.all')}
                onChange={m => { setMode(m); setPage(1); }} />
              <OptionGroup label={t('leaderboard.modeLabel')} options={['', 'practice', 'daily', 'friend']} value={scene}
                format={s => t('timeline.' + (s || 'all'))}
                onChange={s => { setScene(s); setPage(1); }} />
            </div>
          </section>
        </div>
        <section className="card stats-recent-card">
          <h3><History size={17} />{t('stats.personalReplays')}</h3>
          <div className="stats-replay-desktop-list"><DataTable columns={columns} rows={items} rowKey={r => r.id}
            loading={loading} empty={t('timeline.empty')} /></div>
          <div className="stats-replay-mobile-list">{items.map(r => <article className="stats-replay-mobile-item" key={r.id}>
            <div className="stats-replay-mobile-heading"><strong>{description(r)}</strong>{result(r)}</div>
            {series(r)}
            <div className="stats-replay-mobile-footer"><time>{date(r)}</time>{replayButton(r)}</div>
          </article>)}
            {!items.length && <p className="muted">{t(loading ? 'common.loading' : 'timeline.empty')}</p>}
          </div>
          <div className="stats-pagination">
            <button className="btn btn-ghost" aria-label={t('timeline.previous')} disabled={page === 1 || loading} onClick={() => setPage(v => v - 1)}><ChevronLeft size={17} /></button>
            <span>{t('common.page', { page })}</span>
            <button className="btn btn-ghost" aria-label={t('timeline.more')} disabled={!next || loading} onClick={() => setPage(v => v + 1)}><ChevronRight size={17} /></button>
          </div>
        </section>
      </div>
      {selected && <TimelineReplay close={() => setSelected('')}>
        {detailError ? <p role="alert">{detailError} <button className="btn" onClick={() => setDetailRetry(v => v + 1)}>{t('timeline.retry')}</button></p>
          : detail?.gameId === selected ? <Board key={selected} game={detail} identity={identity} busy={false} />
          : <p role="status">{t('common.loading')}</p>}
      </TimelineReplay>}
    </Page>
  );
}
