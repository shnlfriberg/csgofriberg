import type { ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import DataTable, { type Column } from './DataTable';

export function StatsError({ error, retry }: { error?: string; retry: () => void }) {
  const { t } = useTranslation();
  return error ? <div role="alert" className="stats-error">{error}{' '}
    <button type="button" className="btn" onClick={retry}>{t('common.retry')}</button>
  </div> : null;
}

export default function StatsHistory<T extends { id: string }>({ columns, items, mobile, loading, listError,
  empty, page, hasNext, onPage }: {
  columns: Column<T>[];
  items: T[];
  mobile: (row: T) => ReactNode;
  loading: boolean;
  listError?: string;
  empty: string;
  page: number;
  hasNext: boolean;
  onPage: (page: number) => void;
}) {
  const { t } = useTranslation();
  return <section className="card stats-recent-card">
    <h3>{t('stats.personalReplays')}</h3>
    {listError ? <p className="muted">{t('stats.loadFailed')}</p> : <>
      <div className="stats-replay-desktop-list">
        <DataTable columns={columns} rows={items} rowKey={r => r.id} loading={loading} empty={empty} />
      </div>
      <div className="stats-replay-mobile-list">
        {items.map(row => <article className="stats-replay-mobile-item" key={row.id}>{mobile(row)}</article>)}
        {!items.length && <p className="muted">{loading ? t('common.loading') : empty}</p>}
      </div>
    </>}
    <div className="stats-pagination">
      <button type="button" className="btn btn-ghost" aria-label={t('common.previousPage')} disabled={page === 1 || loading}
        onClick={() => onPage(page - 1)}><ChevronLeft size={17} /></button>
      <span>{t('common.page', { page })}</span>
      <button type="button" className="btn btn-ghost" aria-label={t('common.nextPage')} disabled={!hasNext || page >= 10000 || loading}
        onClick={() => onPage(page + 1)}><ChevronRight size={17} /></button>
    </div>
  </section>;
}
