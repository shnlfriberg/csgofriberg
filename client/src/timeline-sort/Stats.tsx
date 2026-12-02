import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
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
  return (
    <Page title={t('timeline.history')}>
      <StatsModeTabs />
      <div className="ts-page">
        <h2>{t('timeline.title')}</h2>
        <div className="ts-controls">
          <select
            aria-label={t('timeline.hand')}
            value={hand}
            onChange={(e) => {
              setPage(1);
              setHand(e.target.value ? (Number(e.target.value) as Hand) : '');
            }}
          >
            <option value="">{t('timeline.allHands')}</option>
            {HANDS.map((size) => (
              <option key={size} value={size}>{t('timeline.handSize', { size })}</option>
            ))}
          </select>
          <select
            aria-label={t('timeline.mode')}
            value={mode}
            onChange={(e) => {
              setPage(1);
              setMode(e.target.value as Mode | '');
            }}
          >
            {(['', ...MODES] as const).map((s) => (
              <option key={s} value={s}>
                {t(s ? modeLabel(s) : 'timeline.all')}
              </option>
            ))}
          </select>
          <select
            aria-label={t('leaderboard.modeLabel')}
            value={scene}
            onChange={(e) => {
              setPage(1);
              setScene(e.target.value);
            }}
          >
            {['', 'practice', 'daily', 'friend'].map((s) => (
              <option key={s} value={s}>
                {t('timeline.' + (s || 'all'))}
              </option>
            ))}
          </select>
        </div>
        {error && (
          <p role="alert">
            {error} <button onClick={() => setRetry((v) => v + 1)}>{t('timeline.retry')}</button>
          </p>
        )}
        {summary && <SummaryList value={summary} />}
        <div className="ts-records">
          {items.map((r) => (
            <article key={r.id} className="ts-panel">
              <strong>
                {t('timeline.' + r.scene)} · {t(modeLabel(r.mode, r.rule))} · {t('timeline.handSize', { size: r.hand ?? r.size })}
              </strong>{' '}
              {r.status === 'cancelled' && <>· {t('timeline.cancelledGame')}</>}
              {r.status !== 'cancelled' && <>· {r.score === null ? t('timeline.abandoned') : r.score + '/' + r.size}</>}
              <p>{new Date(Number(r.finished_at)).toLocaleString(i18n.language)}</p>
              {r.series && <SeriesScore series={r.series} names={r.series.names} side={r.series.side} />}
              {r.status === 'finished' && (
                <button className="btn" onClick={() => setSelected(selected === r.id ? '' : r.id)}>
                  {t('timeline.replay')}
                </button>
              )}
            </article>
          ))}
        </div>
        {selected && <TimelineReplay close={() => setSelected('')}>
          {detailError ? <p role="alert">{detailError} <button className="btn" onClick={() => setDetailRetry(v => v + 1)}>{t('timeline.retry')}</button></p>
            : detail?.gameId === selected ? <Board key={selected} game={detail} identity={identity} busy={false} />
            : <p role="status">{t('common.loading')}</p>}
        </TimelineReplay>}
        {!items.length && summary && <p>{t('timeline.empty')}</p>}
        <div className="ts-actions">
          <button className="btn" disabled={page === 1} onClick={() => setPage(page - 1)}>
            {t('timeline.previous')}
          </button>
          <span>{page}</span>
          <button className="btn" disabled={!next} onClick={() => setPage(page + 1)}>
            {t('timeline.more')}
          </button>
        </div>
      </div>
    </Page>
  );
}
