import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errMsg } from '../../../client/src/api/client';
import type { Hand, Mode } from './types';

interface Row {
  rank: number;
  name: string;
  score: number;
  size: number;
  rule?: number;
}

export function DailyBoard({ mode, day, hand, pageSize }: { mode: Mode; day: string; hand: Hand; pageSize?: number }) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<Row[]>([]),
    [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [page, setPage] = useState(0);
  useEffect(() => {
    let active = true;
    setError('');
    setRows([]);
    setPage(0);
    api
      .get('/timeline-sort/daily/board', { params: { mode, day, hand } })
      .then((r) => {
        if (active) setRows(r.data);
      })
      .catch((e) => {
        if (active) setError(errMsg(e));
      });
    return () => {
      active = false;
    };
  }, [mode, day, hand, retry]);
  return (
    <section className="ts-daily-board">
      <h3>
        {t('timeline.rank')} · {day} · {t('timeline.handSize', { size: hand })}
        {rows[0]?.rule === 1 && ' · ' + t('timeline.legacyRule')}
      </h3>
      {error ? (
        <p role="alert">
          {error} <button onClick={() => setRetry((v) => v + 1)}>{t('timeline.retry')}</button>
        </p>
      ) : rows.length ? (
        <ol>
          {(pageSize ? rows.slice(page * pageSize, (page + 1) * pageSize) : rows).map((r, i) => (
            <li key={i} value={r.rank}>
              {r.name} · {r.score}/{r.size}
            </li>
          ))}
        </ol>
      ) : (
        <p>{t('timeline.empty')}</p>
      )}
      {pageSize && rows.length > pageSize && (
        <nav className="ts-rank-pages" aria-label={t('timeline.rank')}>
          <button className="btn btn-ghost btn-sm" disabled={page === 0} onClick={() => setPage(page - 1)}>{t('timeline.previous')}</button>
          <span>{page + 1} / {Math.ceil(rows.length / pageSize)}</span>
          <button className="btn btn-ghost btn-sm" disabled={(page + 1) * pageSize >= rows.length} onClick={() => setPage(page + 1)}>{t('timeline.more')}</button>
        </nav>
      )}
    </section>
  );
}
