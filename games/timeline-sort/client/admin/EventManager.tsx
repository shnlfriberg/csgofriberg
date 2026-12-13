import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { isAxiosError } from 'axios';
import { useTranslation } from 'react-i18next';
import { api, errMsg } from '../../../../client/src/api/client';
import Badge from '../../../../client/src/components/Badge';
import { useConfirm } from '../../../../client/src/components/ConfirmDialog';
import DataTable, { type Column } from '../../../../client/src/components/DataTable';
import AdminDialog from '../../../../client/src/components/admin/AdminDialog';
import { FilterSelect, Pagination, Panel, SearchBox, Toolbar } from '../../../../client/src/components/admin/ui';
import type { Importance } from '../types';

const path = '/admin/timeline-sort/events';
const changedEvent = 'timeline-catalog-changed';
const tiers: Importance[] = ['historical', 'important', 'general', 'routine', 'reference'];
const labelledNumber = /(?:选手\s*|\bplayer\s+)1962\b|(?<=[\p{L}\p{N}])\s*(?:（(?:19|20)\d{2} 届）|\((?:19|20)\d{2} edition\))/giu;
type EventCard = {
  id: string; text_cn: string; text_en: string; date: string; category: string;
  importance: Importance | null; enabled: boolean; news_url: string | null;
};
type Page = { items: EventCard[]; revision: number; page: number; pageSize: number; total: number; playableCount: number };
type Changes = Partial<Pick<EventCard, 'importance' | 'date' | 'text_cn' | 'text_en' | 'enabled'>>;
type Editor = { original: EventCard; draft: EventCard; revision: number; stale: boolean };
const initialQuery = { q: '', importance: '', status: '', page: 1, pageSize: 25 };

export default function EventManager() {
  const { t, i18n } = useTranslation();
  const conflictMessage = t('timeline.events.conflict');
  const confirm = useConfirm();
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState(initialQuery);
  const [data, setData] = useState<Page | null>(null);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editor, setEditor] = useState<Editor | null>(null);
  const [saving, setSaving] = useState(false);
  const writing = useRef(false);
  const tierOptions = tiers.map(value => ({ value, label: t(`timeline.importance_${value}`) }));

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const q = search.trim();
      setQuery(prev => prev.q === q ? prev : { ...prev, q, page: 1 });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    const request = new AbortController();
    setLoading(true);
    setReadError('');
    const params = { page: query.page, pageSize: query.pageSize, q: query.q || undefined,
      importance: query.importance || undefined, status: query.status || undefined };
    api.get<Page>(path, { params, signal: request.signal }).then(({ data: page }) => {
      if (request.signal.aborted) return;
      // Removing the last match on a page can move the last page under our cursor.
      const last = Math.max(1, Math.ceil(page.total / query.pageSize));
      if (query.page > last) {
        setQuery(prev => ({ ...prev, page: last }));
        return;
      }
      setData(page);
      setLoading(false);
    }).catch(reason => {
      if (!request.signal.aborted) {
        setReadError(errMsg(reason));
        setLoading(false);
      }
    });
    return () => request.abort();
  }, [query]);

  const refresh = useCallback(() => {
    setLoading(true);
    setQuery(prev => ({ ...prev }));
  }, []);

  useEffect(() => {
    function catalogChanged() {
      setEditor(prev => prev && { ...prev, stale: true });
      refresh();
    }
    window.addEventListener(changedEvent, catalogChanged);
    return () => window.removeEventListener(changedEvent, catalogChanged);
  }, [refresh]);

  function startEdit(row: EventCard, revision: number) {
    setError('');
    setNotice('');
    setEditor({ original: row, draft: { ...row }, revision, stale: false });
  }

  async function write(row: EventCard, revision: number, changes: Changes | 'delete', success: string) {
    if (writing.current) return;
    writing.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const url = path + '/' + encodeURIComponent(row.id);
      if (changes === 'delete') await api.delete(url, { data: { revision } });
      else await api.patch(url, { revision, ...changes });
      setEditor(null);
      setNotice(success);
      window.dispatchEvent(new Event(changedEvent));
    } catch (reason) {
      const code = isAxiosError(reason) ? reason.response?.data?.code : undefined;
      if (code === 'STALE_ROUND') {
        setError(conflictMessage);
        setEditor(prev => prev && { ...prev, stale: true });
        refresh();
      } else if (code === 'GAME_VARIANT_UNAVAILABLE') {
        setError(t('timeline.events.unavailable'));
      } else {
        setError(errMsg(reason));
      }
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }

  async function remove(row: EventCard, revision: number) {
    if (await confirm({ title: t('timeline.events.deleteTitle'), message: (i18n.language === 'en' ? row.text_en : row.text_cn) + ' · ' + row.date,
      confirmLabel: t('timeline.events.deleteConfirm'), tone: 'danger' })) {
      await write(row, revision, 'delete', t('timeline.events.deleted'));
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor || editor.stale) return;
    const { draft, original, revision } = editor;
    const changes: Changes = {};
    for (const key of ['text_cn', 'text_en'] as const) {
      const value = draft[key].trim();
      if (!value || /(?:^|\D)(?:19|20)\d{2}(?!\d)/.test(value.replace(labelledNumber, ' '))) {
        setError(t('timeline.events.invalidPrompt'));
        return;
      }
      if (value !== original[key]) changes[key] = value;
    }
    if (draft.date !== original.date) changes.date = draft.date;
    if (draft.importance !== original.importance) changes.importance = draft.importance;
    if (Object.keys(changes).length) void write(original, revision, changes, t('timeline.events.saved'));
  }

  const unavailable = loading || saving || Boolean(readError);
  const columns: Column<EventCard>[] = [
    { key: 'date', title: t('timeline.events.date'), render: row => <span className="admin-cell-stack">
      <time dateTime={row.date}>{row.date}</time><small>{t('timeline.' + row.category, { defaultValue: row.category })}</small>
    </span> },
    { key: 'event', title: t('timeline.events.event'), render: row => <span className="admin-cell-stack">
      <strong>{row.text_cn}</strong><small lang="en">{row.text_en}</small>
      <small>{row.id}{row.news_url && <> · <a href={row.news_url} target="_blank" rel="noreferrer">{t('timeline.events.source')}</a></>}</small>
    </span> },
    { key: 'importance', title: t('timeline.events.importance'), render: row => row.importance ? t(`timeline.importance_${row.importance}`) : t('timeline.events.ungraded') },
    { key: 'status', title: t('timeline.events.status'), render: row => <Badge text={row.enabled ? t('timeline.events.enabled') : t('timeline.events.disabled')} color={row.enabled ? 'green' : 'gray'} /> },
    { key: 'actions', title: t('admin.actions'), render: row => <span className="admin-row-actions">
      <button type="button" className="admin-action" disabled={unavailable} onClick={() => startEdit(row, data!.revision)}>{t('admin.edit')}</button>
      <button type="button" className="admin-action" disabled={unavailable}
        onClick={() => void write(row, data!.revision, { enabled: !row.enabled }, row.enabled ? t('timeline.events.deactivated') : t('timeline.events.activated'))}>
        {row.enabled ? t('admin.disable') : t('admin.enable')}
      </button>
      <button type="button" className="admin-action is-danger" disabled={unavailable}
        onClick={() => void remove(row, data!.revision)}>{t('timeline.events.remove')}</button>
    </span> },
  ];
  const updatedRow = editor?.stale && data?.revision !== editor.revision
    ? data?.items.find(row => row.id === editor.original.id) : undefined;
  const changed = editor && (editor.draft.importance !== editor.original.importance
    || editor.draft.date !== editor.original.date || editor.draft.text_cn.trim() !== editor.original.text_cn
    || editor.draft.text_en.trim() !== editor.original.text_en);

  return <div className="admin-stack">
    {readError && <div role="alert" className="admin-callout is-danger">{readError}{' '}
      <button type="button" className="admin-action" onClick={refresh}>{t('common.retry')}</button></div>}
    {error && !editor && <div role="alert" className="admin-callout is-danger">{error}</div>}
    {notice && <div role="status" className="admin-callout">{notice}</div>}
    <Panel flush className="admin-list-panel">
      <Toolbar end={<>
        {!readError && data?.playableCount != null && <small className="muted">
          {t('timeline.events.playableCount', { total: data.playableCount.toLocaleString(i18n.language) })}
        </small>}
        <button type="button" className="btn btn-ghost btn-sm" disabled={loading || saving} onClick={refresh}>{t('timeline.events.refresh')}</button>
      </>}>
        <SearchBox value={search} onChange={setSearch} placeholder={t('timeline.events.search')} />
        <FilterSelect label={t('timeline.events.importance')} value={query.importance} options={[{ value: '', label: t('timeline.events.allImportance') }, ...tierOptions,
          { value: 'ungraded', label: t('timeline.events.ungraded') }]} onChange={importance => setQuery(prev => ({ ...prev, importance, page: 1 }))} />
        <FilterSelect label={t('timeline.events.status')} value={query.status} options={[{ value: '', label: t('timeline.events.allStatus') },
          { value: 'enabled', label: t('timeline.events.enabled') }, { value: 'disabled', label: t('timeline.events.disabled') }]}
          onChange={status => setQuery(prev => ({ ...prev, status, page: 1 }))} />
      </Toolbar>
      <div className="admin-table"><DataTable columns={columns} rows={readError ? [] : data?.items ?? []} rowKey={row => row.id}
        loading={loading} empty={readError ? t('timeline.events.notLoaded') : t('timeline.events.noResults')} /></div>
      {data && !readError && <Pagination page={query.page} totalPages={Math.ceil(data.total / query.pageSize)} total={data.total}
        pageSize={query.pageSize} pageSizes={[25, 50, 100]} loading={loading || saving}
        onPage={page => setQuery(prev => ({ ...prev, page }))}
        onPageSize={pageSize => setQuery(prev => ({ ...prev, pageSize, page: 1 }))} />}
    </Panel>
    {editor && <AdminDialog title={t('timeline.events.editTitle')} subtitle={editor.original.id} onClose={() => { if (!saving) { setEditor(null); setError(''); } }}>
      <form className="admin-form-stack" onSubmit={save}>
        <label className="admin-field">{t('timeline.events.promptCN')}<textarea className="input" readOnly={saving || editor.stale} rows={3} required maxLength={600} value={editor.draft.text_cn}
          onChange={e => setEditor({ ...editor, draft: { ...editor.draft, text_cn: e.target.value } })} /></label>
        <label className="admin-field">{t('timeline.events.promptEN')}<textarea className="input" readOnly={saving || editor.stale} rows={3} required maxLength={600} lang="en" value={editor.draft.text_en}
          onChange={e => setEditor({ ...editor, draft: { ...editor.draft, text_en: e.target.value } })} /></label>
        <label className="admin-field">{t('timeline.events.date')}<input className="input" readOnly={saving || editor.stale} type="date" required value={editor.draft.date}
          onChange={e => setEditor({ ...editor, draft: { ...editor.draft, date: e.target.value } })} /></label>
        <label className="admin-field">{t('timeline.events.eventImportance')}<select className="input" disabled={saving || editor.stale} value={editor.draft.importance ?? ''}
          onChange={e => setEditor({ ...editor, draft: { ...editor.draft, importance: e.target.value as Importance } })}>
          {!editor.original.importance && <option value="" disabled>{t('timeline.events.ungraded')}</option>}
          {tierOptions.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        {(error || editor.stale) && <div role="alert" className="admin-callout is-danger">{editor.stale ? conflictMessage : error}</div>}
        {editor.stale && !loading && <div className="admin-callout">
          {readError ? <button type="button" className="admin-action" onClick={refresh}>{t('timeline.events.retryVersion')}</button>
            : updatedRow ? <>
              <strong>{t('timeline.events.currentVersion')}</strong><p>{updatedRow.text_cn}</p><p lang="en">{updatedRow.text_en}</p>
              <p>{updatedRow.date} · {updatedRow.importance ? t(`timeline.importance_${updatedRow.importance}`) : t('timeline.events.ungraded')}</p>
              <button type="button" className="admin-action" onClick={() => startEdit(updatedRow, data!.revision)}>{t('timeline.events.reedit')}</button>
            </> : t('timeline.events.outOfList')}
        </div>}
        <div className="admin-panel-actions">
          <button type="submit" className="btn" disabled={saving || editor.stale || !changed}>{t('timeline.events.save')}</button>
          <button type="button" className="btn btn-ghost" disabled={saving} onClick={() => { setEditor(null); setError(''); }}>{t('common.cancel')}</button>
        </div>
      </form>
    </AdminDialog>}
  </div>;
}
