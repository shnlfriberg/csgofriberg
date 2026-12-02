import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errMsg } from '../api/client';
import { useAuth } from '../store/auth';
export default function PlayerEvents({ id }: { id: number }) {
  const { t, i18n } = useTranslation(),
    owner = useAuth((s) => s.user?.id ?? null);
  const [rows, setRows] = useState<
      { source_id: string; date: string; cn: string; en: string; url: string | null }[]
    >([]),
    [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    setRows([]);
    setError('');
    api
      .get('/timeline-sort/career/' + id)
      .then((r) => {
        if (active) setRows(r.data);
      })
      .catch((e) => {
        if (active) setError(errMsg(e));
      });
    return () => {
      active = false;
    };
  }, [id, owner]);
  return (
    <details>
      <summary>{t('timeline.careerEvents')}</summary>
      {error ? (
        <p>{error}</p>
      ) : rows.length ? (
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
