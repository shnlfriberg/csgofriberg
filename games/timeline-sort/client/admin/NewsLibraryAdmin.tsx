import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { isAxiosError } from 'axios';
import { api, errMsg } from '../../../../client/src/api/client';
import { ensurePow } from '../../../../client/src/api/pow';
import { useConfirm } from '../../../../client/src/components/ConfirmDialog';
import { Panel, Segmented, SimplePager } from '../../../../client/src/components/admin/ui';
import '../news-library.css';

const PATH = '/admin/timeline-news';
const UPLOAD_BYTES = 350 * 1024;
const UPLOAD_ROWS = 700;
const MAX_LINE_CHARS = 64 * 1024;

const tierNames = ['historical', 'important', 'general', 'routine', 'reference'] as const;
type Importance = (typeof tierNames)[number];
const importanceKeys: Record<Importance, string> = {
  historical: 'adminUi.newsImpHistorical',
  important: 'adminUi.newsImpImportant',
  general: 'adminUi.newsImpGeneral',
  routine: 'adminUi.newsImpRoutine',
  reference: 'adminUi.newsImpReference',
};
type Distribution = Record<Importance, number>;
type State = { version: string; revision: number; total: number; tiers: Distribution };
type Preview = { version: string; total: number; tiers: Distribution; added: number; changed: number; removed: number };
type Version = Preview & { actor: string; publishedAt: number };
type Entry = {
  news_id: number; url: string; original_title: string; published_date: string; title_zh: string;
  event_key: string; event_zh: string; event_date: string | null; kind: string;
  importance: Importance; importance_reason: string; review_status: 'reviewed' | 'draft'; origin: string;
  cards?: { prompt: string; date: string; kind: string }[];
  body_evidence?: string; body_verified_at?: string;
  body_review?: 'pending' | 'verified' | 'not_requested'; body_review_reason?: string;
  occurrence_number?: number; occurrence_scope?: string; related_news_ids?: number[];
};
type List = { items: Entry[]; hasMore: boolean };
type History = { versions: Version[]; hasMore: boolean };
type Filter = { q?: string; importance?: string; scope?: string; bodyReview?: string; from?: string; to?: string; dateField?: string };

const errorMessageKeys: Record<string, string> = {
  STALE_ROUND: 'adminUi.newsErrStaleRound',
  NEWS_DUPLICATE_ID: 'adminUi.newsErrDuplicateId',
  NEWS_CHUNK_CONFLICT: 'adminUi.newsErrChunkConflict',
  NEWS_CHUNK_OUT_OF_ORDER: 'adminUi.newsErrChunkOutOfOrder',
  NEWS_IMPORT_EXPIRED: 'adminUi.newsErrImportExpired',
  NEWS_IMPORT_STATE: 'adminUi.newsErrImportState',
  NEWS_LIMIT_REACHED: 'adminUi.newsErrLimitReached',
};

function describe(t: TFunction, error: unknown) {
  if (isAxiosError(error)) {
    const data = error.response?.data;
    const key = data?.code ? errorMessageKeys[data.code] : undefined;
    return [key ? t(key) : errMsg(error), data?.news_id, data?.field, data?.reason].filter(Boolean).join(' · ');
  }
  return error instanceof Error ? error.message : errMsg(error);
}

async function uploadNewsFile(t: TFunction, file: File, send: (chunk: number, rows: unknown[]) => Promise<void>) {
  const encoder = new TextEncoder();
  const reader = file.stream().pipeThrough(new TextDecoderStream('utf-8', { fatal: true })).getReader();
  let pending = '';
  let rows: unknown[] = [];
  let lineNumbers: number[] = [];
  let bytes = 12;
  let chunk = 0;
  let line = 0;
  async function flush() {
    if (!rows.length) return;
    try {
      await send(chunk, rows);
    } catch (error) {
      const row = isAxiosError(error) ? Number(error.response?.data?.row) : NaN;
      const where = lineNumbers[row - 1] ?? lineNumbers[0];
      throw new Error(t('adminUi.newsLineNearError', { line: where, detail: describe(t, error) }));
    }
    chunk++;
    rows = [];
    lineNumbers = [];
    bytes = 12;
  }
  async function add(raw: string) {
    line++;
    if (raw.length > MAX_LINE_CHARS) throw new Error(t('adminUi.newsLineTooLong', { line }));
    if (!raw.trim()) return;
    let row: unknown;
    try {
      row = JSON.parse(raw);
    } catch {
      throw new Error(t('adminUi.newsLineInvalidJson', { line }));
    }
    const size = encoder.encode(JSON.stringify(row)).byteLength + 1;
    if (size + 12 > UPLOAD_BYTES) throw new Error(t('adminUi.newsLineTooLong', { line }));
    if (rows.length >= UPLOAD_ROWS || bytes + size > UPLOAD_BYTES) await flush();
    rows.push(row);
    lineNumbers.push(line);
    bytes += size;
  }
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const lines = (pending + value).split('\n');
      pending = lines.pop() ?? '';
      if (pending.length > MAX_LINE_CHARS) throw new Error(t('adminUi.newsLineTooLong', { line: line + 1 }));
      for (const raw of lines) await add(raw);
    }
    if (pending) await add(pending);
    await flush();
    if (!chunk) throw new Error(t('adminUi.newsEmptyFile'));
    return chunk;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

const number = (value: number) => value.toLocaleString();

async function getEntries(version: string, filter: Filter, page: number) {
  return (await api.get<List>(PATH + '/entries', { params: { version, ...filter, page } })).data;
}

async function getHistory(page: number) {
  return (await api.get<History>(PATH + '/versions', { params: { page } })).data;
}

async function download(version: string) {
  await ensurePow();
  const link = document.createElement('a');
  link.href = '/api' + PATH + '/export/' + version;
  link.download = 'timeline-news-' + version + '.jsonl';
  link.click();
}

export function NewsLibraryAdmin() {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [tool, setTool] = useState<'browse' | 'import' | 'history'>('browse');
  const [expandedFilters, setExpandedFilters] = useState(false);
  const [current, setCurrent] = useState<State | null>(null);
  const [entries, setEntries] = useState<List>({ items: [], hasMore: false });
  const [history, setHistory] = useState<History>({ versions: [], hasMore: false });
  const [filter, setFilter] = useState<Filter>({});
  const [page, setPage] = useState(1);
  const [historyPage, setHistoryPage] = useState(1);
  const [file, setFile] = useState<File | null>(null);
  const [mode, setMode] = useState('merge');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [progress, setProgress] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const importanceLabel = (tier: Importance) => t(importanceKeys[tier]);
  const distribution = (counts: Distribution) =>
    tierNames.map(tier => importanceLabel(tier) + ' ' + number(counts[tier])).join(' · ');

  async function refresh(activeFilter = filter) {
    const [{ data: state }, versions] = await Promise.all([api.get<State>(PATH), getHistory(1)]);
    const rows = await getEntries(state.version, activeFilter, 1);
    setCurrent(state);
    setHistory(versions);
    setHistoryPage(1);
    setEntries(rows);
    setPage(1);
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (error) {
      setError(describe(t, error));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { void run(() => refresh({})); }, []);

  async function browse(nextFilter: Filter, nextPage: number) {
    if (!current) return;
    setEntries(await getEntries(current.version, nextFilter, nextPage));
    setFilter(nextFilter);
    setPage(nextPage);
  }

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const criteria: Filter = {};
    for (const key of ['q', 'importance', 'scope', 'bodyReview', 'from', 'to', 'dateField'] as const) {
      const value = String(fields.get(key) ?? '').trim();
      if (value) criteria[key] = value;
    }
    void run(() => browse(criteria, 1));
  }

  async function importPreview() {
    if (!current || !file) return;
    if (preview) await api.delete(PATH + '/imports/' + preview.version);
    setPreview(null);
    setProgress(0);
    setNotice('');
    const { data } = await api.post<{ version: string }>(PATH + '/imports', { revision: current.revision, mode });
    const destination = PATH + '/imports/' + data.version;
    try {
      const chunks = await uploadNewsFile(t, file, async (chunk, rows) => {
        const url = destination + '/chunks/' + chunk;
        async function send() {
          return api.put<{ received: number }>(url, { rows }, { timeout: 60_000 });
        }
        let result;
        try {
          result = await send();
        } catch (e) {
          if (!isAxiosError(e) || (e.response && e.response.status < 500)) throw e;
          result = await send();
        }
        setProgress(result.data.received);
      });
      setPreview((await api.post<Preview>(destination + '/preview', { chunks }, { timeout: 120_000 })).data);
    } catch (e) {
      await api.delete(destination).catch(() => undefined);
      throw e;
    }
  }

  async function publish() {
    if (!preview) return;
    const { data } = await api.post<{ unchanged: boolean }>(PATH + '/imports/' + preview.version + '/publish', undefined, { timeout: 120_000 });
    setPreview(null);
    setProgress(0);
    setNotice(t(data.unchanged ? 'adminUi.newsUnchanged' : 'adminUi.newsPublished'));
    await refresh();
  }

  async function activate(version: string) {
    if (!current) return;
    const confirmed = await confirm({
      title: t('adminUi.newsActivateTitle'),
      message: t('adminUi.newsActivateMessage'),
      confirmLabel: t('adminUi.newsActivateVersion'),
      tone: 'warning',
    });
    if (!confirmed) return;
    await api.post(PATH + '/activate', { version, revision: current.revision });
    clearPreview();
    setNotice(t('adminUi.newsActivated'));
    await refresh();
  }

  async function loadHistory(nextPage: number) {
    setHistory(await getHistory(nextPage));
    setHistoryPage(nextPage);
  }

  function clearPreview() {
    if (preview) void api.delete(PATH + '/imports/' + preview.version).catch(() => undefined);
    setPreview(null);
    setProgress(0);
    setNotice('');
  }

  return (
    <div className="admin-stack timeline-admin" aria-busy={busy}>
      {error && <p className="admin-callout is-danger" role="alert">{error}</p>}
      {notice && <p className="admin-callout" role="status">{notice}</p>}
      <Panel title={t('timeline.current')} description={current && t('timeline.revisionLabel', { revision: current.revision })}
        actions={<>
          <button type="button" className="btn" disabled={busy} onClick={() => void run(() => refresh())}>{t('adminUi.refresh')}</button>
          <button type="button" className="btn" disabled={busy || !current}
            onClick={() => current && void run(() => download(current.version))}>{t('adminUi.newsExportAll')}</button>
        </>}>
        {current ? <div className="timeline-catalog-counts"><strong>{t('adminUi.newsTotalCount', { count: number(current.total) })}</strong><p>{distribution(current.tiers)}</p></div>
          : <p role="status">{busy ? t('common.loading') : t('adminUi.newsUnavailable')}</p>}
      </Panel>
      <div className="timeline-tools"><Segmented label={t('adminUi.newsManageLabel')} value={tool} onChange={setTool}
        options={[
          { value: 'browse', label: t('adminUi.newsTabBrowse') },
          { value: 'import', label: t('adminUi.newsTabImport') },
          { value: 'history', label: t('adminUi.newsTabHistory') },
        ]} /></div>

      <div hidden={tool !== 'browse'}>
        <Panel title={t('adminUi.newsSearchTitle')} actions={<button type="button" className="btn btn-sm" disabled={busy || !current}
            onClick={() => void run(async () => { await browse({ scope: 'playable', bodyReview: 'pending' }, 1); setExpandedFilters(true); })}>{t('adminUi.newsPlayablePendingBody')}</button>}>
          <form key={JSON.stringify(filter)} className="admin-form-stack" onSubmit={search}>
            <div className="timeline-search-fields">
              <label className="admin-field">{t('adminUi.newsSearchField')}<input className="input" name="q" type="search" defaultValue={filter.q} maxLength={100}
                placeholder={t('adminUi.newsSearchPlaceholder')} /></label>
              <label className="admin-field">{t('adminUi.newsScope')}<select className="input" name="scope" defaultValue={filter.scope}>
                <option value="">{t('adminUi.newsScopeAll')}</option><option value="events">{t('adminUi.newsScopeEvents')}</option><option value="playable">{t('adminUi.newsScopePlayable')}</option>
              </select></label>
              <button type="submit" className="btn primary" disabled={busy || !current}>{t('adminUi.filterSubmit')}</button>
            </div>
            <div className="admin-panel-actions">
              <button type="button" className="admin-action" aria-expanded={expandedFilters} aria-controls="timeline-news-filters"
                onClick={() => setExpandedFilters(!expandedFilters)}>{t('adminUi.newsMoreFilters')}</button>
              {Object.entries(filter).some(([key, value]) => key !== 'dateField' || value === 'event') &&
                <button type="button" className="admin-action" disabled={busy} onClick={() => void run(() => browse({}, 1))}>{t('adminUi.clearFilters')}</button>}
            </div>
            <div id="timeline-news-filters" className="timeline-extra-filters" hidden={!expandedFilters}>
              <label className="admin-field">{t('adminUi.newsImportance')}<select className="input" name="importance" defaultValue={filter.importance}>
                <option value="">{t('adminUi.allOption')}</option>
                {tierNames.map(tier => <option value={tier} key={tier}>{importanceLabel(tier)}</option>)}
              </select></label>
              <label className="admin-field">{t('adminUi.newsBodyReview')}<select className="input" name="bodyReview" defaultValue={filter.bodyReview}>
                <option value="">{t('adminUi.allOption')}</option><option value="pending">{t('adminUi.newsBodyPending')}</option>
                <option value="verified">{t('adminUi.newsBodyVerified')}</option><option value="not_requested">{t('adminUi.newsBodyNotRequested')}</option>
              </select></label>
              <label className="admin-field">{t('adminUi.newsDateField')}<select className="input" name="dateField" defaultValue={filter.dateField}>
                <option value="published">{t('adminUi.newsDatePublished')}</option><option value="event">{t('adminUi.newsDateEvent')}</option>
              </select></label>
              <label className="admin-field">{t('adminUi.newsDateFrom')}<input className="input" name="from" type="date" defaultValue={filter.from} /></label>
              <label className="admin-field">{t('adminUi.newsDateTo')}<input className="input" name="to" type="date" defaultValue={filter.to} /></label>
            </div>
          </form>
          {entries.items.length > 0 ? (
            <ul className="timeline-news-results" aria-label={t('adminUi.newsResultsLabel')}>
              {entries.items.map(row => <li key={row.news_id}>
                <div className="timeline-news-heading">
                  <a href={row.url} target="_blank" rel="noreferrer">#{row.news_id} {row.title_zh || row.original_title}</a>
                  <time dateTime={row.published_date}>{row.published_date}</time>
                </div>
                {row.event_zh && row.event_zh.trim() !== (row.title_zh || row.original_title).trim() && <p>{row.event_zh}</p>}
                <div className="timeline-news-meta">
                  <span>{importanceLabel(row.importance)}</span>
                  <span>{t(row.review_status === 'reviewed' ? 'adminUi.newsReviewed' : 'adminUi.newsDraft')}</span>
                  {row.body_review === 'pending' && <span className="timeline-pending">{t('adminUi.newsBodyPending')}</span>}
                  {row.event_date && <span>{t('adminUi.newsEventDateValue', { date: row.event_date })}</span>}
                </div>
                <details><summary>{t('adminUi.newsDetails')}</summary>
                  <div className="timeline-news-detail">
                    {row.title_zh && <p>{row.original_title}</p>}
                    {row.importance_reason && <p>{row.importance_reason}</p>}
                    {row.cards?.map(card => <p key={card.prompt}><strong>{card.prompt}</strong><br />
                      {t('adminUi.newsCardDate', { kind: t('timeline.date_' + card.kind), date: card.date })}</p>)}
                    {row.occurrence_number && <p>{t('adminUi.newsOccurrence', { scope: row.occurrence_scope, number: row.occurrence_number })}</p>}
                    {row.related_news_ids?.length ? <div>{t('adminUi.newsRelated')} {row.related_news_ids.map(id => <button key={id} type="button"
                      className="admin-action" disabled={busy} onClick={() => void run(() => browse({ q: String(id) }, 1))}>#{id}</button>)}</div> : null}
                    {row.body_review === 'pending' && row.body_review_reason && <p>{t('adminUi.newsBodyPendingReason', { reason: row.body_review_reason })}</p>}
                    {row.body_evidence && <p><strong>{t('adminUi.newsBodyEvidence')}</strong> · {row.body_verified_at}<br />{row.body_evidence}</p>}
                    <small>{row.kind} · {row.event_key} · {row.origin}</small>
                  </div>
                </details>
              </li>)}
            </ul>
          ) : current && <p className="admin-empty">{t('adminUi.newsEmpty')}</p>}
          {current && <SimplePager page={page} hasNext={entries.hasMore} loading={busy} onPage={next => void run(() => browse(filter, next))} />}
        </Panel>
      </div>
      <div hidden={tool !== 'import'}>
        <Panel title={t('adminUi.newsTabImport')}>
          <div className="timeline-import-fields">
            <label className="admin-field">{t('adminUi.newsChooseFile')}
              <input className="input" type="file" accept=".jsonl,.ndjson" disabled={busy}
                onChange={(event) => {
                  setFile(event.currentTarget.files?.[0] ?? null);
                  clearPreview();
                }} />
            </label>
            <label className="admin-field">{t('adminUi.newsImportMode')}
              <select className="input" value={mode} disabled={busy} onChange={(event) => {
                clearPreview();
                setMode(event.currentTarget.value);
              }}>
                <option value="merge">{t('adminUi.newsModeMerge')}</option>
                <option value="replace">{t('adminUi.newsModeReplace')}</option>
              </select>
            </label>
            <button className="btn" type="button" disabled={busy || !current || !file}
              onClick={() => void run(importPreview)}>{t('adminUi.newsPreviewBtn')}</button>
            {busy && progress > 0 && <span role="status">{t('adminUi.newsUploadedCount', { count: number(progress) })}</span>}
          </div>
          {preview && <div className="admin-callout timeline-preview">
            <strong role="status">{t('adminUi.newsPreviewSummary', {
              added: number(preview.added),
              changed: number(preview.changed),
              removed: number(preview.removed),
              total: number(preview.total),
            })}</strong>
            <p>{distribution(preview.tiers)}</p>
            <button type="button" className="btn primary" disabled={busy} onClick={() => void run(publish)}>{t('adminUi.newsPublishBtn')}</button>
          </div>}
        </Panel>
      </div>
      {tool === 'history' && <Panel title={t('adminUi.newsTabHistory')}>
        {history.versions.map(version => (
          <article className="timeline-version" key={version.version}>
            <div>
              <strong>{version.version === current?.version ? t('adminUi.newsCurrentPrefix') : ''}
                {version.publishedAt ? new Date(version.publishedAt).toLocaleString() : t('adminUi.newsInitialEmpty')} · {t('adminUi.newsArticleCount', { count: number(version.total) })}</strong>
              <div><code title={version.actor}>{version.version.slice(0, 8)}</code></div>
            </div>
            <div className="admin-panel-actions">
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void run(() => download(version.version))}>{t('adminUi.newsExportVersion')}</button>
              {current && version.version !== current.version && <button type="button" className="btn btn-sm" disabled={busy}
                onClick={() => void run(() => activate(version.version))}>{t('adminUi.newsActivateVersion')}</button>}
            </div>
          </article>
        ))}
        <SimplePager page={historyPage} hasNext={history.hasMore} loading={busy} onPage={next => void run(() => loadHistory(next))} />
      </Panel>}
    </div>
  );
}
