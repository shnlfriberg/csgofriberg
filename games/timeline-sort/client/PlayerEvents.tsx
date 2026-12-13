import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errMsg } from '../../../client/src/api/client';
import { useAuth } from '../../../client/src/store/auth';
export default function PlayerEvents({ id }: { id: number }) {
  const { t, i18n } = useTranslation(),
    owner = useAuth((s) => s.user?.id ?? null);
  const [requested, setRequested] = useState(false);
  const [rows, setRows] = useState<
      { source_id: string; date: string; cn: string; en: string; url: string | null }[]
    >([]),
    [loading, setLoading] = useState(true),
    [retry, setRetry] = useState(0),
    [error, setError] = useState('');
  useEffect(() => {
    if (!requested) return;
    const controller = new AbortController();
    setRows([]);
    setLoading(true);
    setError('');
    api
      .get('/timeline-sort/career/' + id, { signal: controller.signal })
      .then((r) => {
        if (!controller.signal.aborted) setRows(r.data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(errMsg(e));
      }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [id, owner, requested, retry]);
  return (
    <details onToggle={(event) => { if (event.currentTarget.open) setRequested(true); }}>
      <summary>{t('timeline.careerEvents')}</summary>
      {error ? (
        <p role="alert">{error} <button className="btn btn-sm" onClick={() => setRetry(v => v + 1)}>{t('timeline.retry')}</button></p>
      ) : loading ? <p role="status">{t('common.loading')}</p> : rows.length ? (
        <ol>
          {rows.map((r) => (
            <li key={r.source_id + r.date}>
              <time>{r.date}</time> · {i18n.language === 'zh' ? r.cn : r.en}{' '}
              {r.url && (
                <a href={r.url} target="_blank" rel="noopener noreferrer">
                  {t('timeline.source')}
                </a>
              )}
            </li>
          ))}
        </ol>
      ) : (
        <p>{t('timeline.empty')}</p>
      )}
    </details>
  );
}
