import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { isAxiosError } from 'axios';
import { api, errMsg } from '../api/client';
import { ensurePow } from '../api/pow';
import { Panel, Segmented, SimplePager } from '../components/admin/ui';
import './news-library.css';

const PATH = '/admin/timeline-news';
const UPLOAD_BYTES = 350 * 1024;
const UPLOAD_ROWS = 700;
const MAX_LINE_CHARS = 64 * 1024;

const importanceLabels = {
  historical: '历史', important: '重要', general: '一般', routine: '日常', reference: '采访等废旧资料',
} as const;
type Importance = keyof typeof importanceLabels;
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

const messages: Record<string, string> = {
  STALE_ROUND: '当前版本已更新。请刷新并重新预检。',
  NEWS_DUPLICATE_ID: '导入文件中有重复的新闻编号。',
  NEWS_CHUNK_CONFLICT: '上传分块内容冲突。请重新预检。',
  NEWS_CHUNK_OUT_OF_ORDER: '上传顺序不完整。请重新预检。',
  NEWS_IMPORT_EXPIRED: '暂存内容已过期。请重新预检。',
  NEWS_IMPORT_STATE: '暂存内容不可用。请重新预检。',
  NEWS_LIMIT_REACHED: '新闻事件库已达到 150,000 条上限。',
};

function describe(error: unknown) {
  if (isAxiosError(error)) {
    const data = error.response?.data;
    return [messages[data?.code] ?? errMsg(error), data?.news_id, data?.field, data?.reason].filter(Boolean).join(' · ');
  }
  return error instanceof Error ? error.message : errMsg(error);
}

async function uploadNewsFile(file: File, send: (chunk: number, rows: unknown[]) => Promise<void>) {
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
      throw new Error('第 ' + where + ' 行附近 · ' + describe(error));
    }
    chunk++;
    rows = [];
    lineNumbers = [];
    bytes = 12;
  }
  async function add(raw: string) {
    line++;
    if (raw.length > MAX_LINE_CHARS) throw new Error('第 ' + line + ' 行过长。');
    if (!raw.trim()) return;
    let row: unknown;
    try {
      row = JSON.parse(raw);
    } catch {
      throw new Error('第 ' + line + ' 行不是有效的 JSON。');
    }
    const size = encoder.encode(JSON.stringify(row)).byteLength + 1;
    if (size + 12 > UPLOAD_BYTES) throw new Error('第 ' + line + ' 行过长。');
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
      if (pending.length > MAX_LINE_CHARS) throw new Error('第 ' + (line + 1) + ' 行过长。');
      for (const raw of lines) await add(raw);
    }
    if (pending) await add(pending);
    await flush();
    if (!chunk) throw new Error('请选择至少包含一条新闻的 UTF-8 JSONL 文件。');
    return chunk;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

const number = (value: number) => value.toLocaleString();
const tierNames = Object.keys(importanceLabels) as Importance[];
const distribution = (counts: Distribution) => tierNames.map(tier => importanceLabels[tier] + ' ' + number(counts[tier])).join(' · ');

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
      setError(describe(error));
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
      const chunks = await uploadNewsFile(file, async (chunk, rows) => {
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
    setNotice(data.unchanged ? '内容相同，沿用当前版本。' : '新闻事件库已发布。');
    await refresh();
  }

  async function activate(version: string) {
    if (!current || !window.confirm('启用这个历史版本？当前版本仍会保留，可随时启用。')) return;
    await api.post(PATH + '/activate', { version, revision: current.revision });
    clearPreview();
    setNotice('已启用历史版本。');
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
          <button className="btn" disabled={busy} onClick={() => void run(() => refresh())}>刷新</button>
          <button className="btn" disabled={busy || !current}
            onClick={() => current && void run(() => download(current.version))}>导出全库 JSONL</button>
        </>}>
        {current ? <div className="timeline-catalog-counts"><strong>共 {number(current.total)} 篇</strong><p>{distribution(current.tiers)}</p></div>
          : <p role="status">{busy ? t('common.loading') : '新闻库暂不可用'}</p>}
      </Panel>
      <div className="timeline-tools"><Segmented label="新闻库管理" value={tool} onChange={setTool}
        options={[{ value: 'browse', label: '检索新闻' }, { value: 'import', label: '导入新闻' }, { value: 'history', label: '新闻库版本' }]} /></div>

      <div hidden={tool !== 'browse'}>
        <Panel title="新闻检索" actions={<button className="btn btn-sm" disabled={busy || !current}
            onClick={() => void run(async () => { await browse({ scope: 'playable', bodyReview: 'pending' }, 1); setExpandedFilters(true); })}>可玩题卡待核正文</button>}>
          <form key={JSON.stringify(filter)} className="admin-form-stack" onSubmit={search}>
            <div className="timeline-search-fields">
              <label className="admin-field">搜索<input className="input" name="q" type="search" defaultValue={filter.q} maxLength={100}
                placeholder="标题、事件或新闻编号" /></label>
              <label className="admin-field">检索范围<select className="input" name="scope" defaultValue={filter.scope}>
                <option value="">全库（含资料）</option><option value="events">仅事件新闻</option><option value="playable">当前可玩题卡</option>
              </select></label>
              <button className="btn primary" disabled={busy || !current}>筛选</button>
            </div>
            <div className="admin-panel-actions">
              <button type="button" className="admin-action" aria-expanded={expandedFilters} aria-controls="timeline-news-filters"
                onClick={() => setExpandedFilters(!expandedFilters)}>更多筛选</button>
              {Object.entries(filter).some(([key, value]) => key !== 'dateField' || value === 'event') &&
                <button type="button" className="admin-action" disabled={busy} onClick={() => void run(() => browse({}, 1))}>清除筛选</button>}
            </div>
            <div id="timeline-news-filters" className="timeline-extra-filters" hidden={!expandedFilters}>
              <label className="admin-field">重要度<select className="input" name="importance" defaultValue={filter.importance}>
                <option value="">全部</option>
                {tierNames.map(tier => <option value={tier} key={tier}>{importanceLabels[tier]}</option>)}
              </select></label>
              <label className="admin-field">正文核对<select className="input" name="bodyReview" defaultValue={filter.bodyReview}>
                <option value="">全部</option><option value="pending">待核正文</option>
                <option value="verified">已核正文</option><option value="not_requested">未列入本轮核对</option>
              </select></label>
              <label className="admin-field">日期类型<select className="input" name="dateField" defaultValue={filter.dateField}>
                <option value="published">报道日期</option><option value="event">事件日期</option>
              </select></label>
              <label className="admin-field">开始日期<input className="input" name="from" type="date" defaultValue={filter.from} /></label>
              <label className="admin-field">结束日期<input className="input" name="to" type="date" defaultValue={filter.to} /></label>
            </div>
          </form>
          {entries.items.length > 0 ? (
            <ul className="timeline-news-results" aria-label="新闻检索结果">
              {entries.items.map(row => <li key={row.news_id}>
                <div className="timeline-news-heading">
                  <a href={row.url} target="_blank" rel="noreferrer">#{row.news_id} {row.title_zh || row.original_title}</a>
                  <time dateTime={row.published_date}>{row.published_date}</time>
                </div>
                {row.event_zh && row.event_zh.trim() !== (row.title_zh || row.original_title).trim() && <p>{row.event_zh}</p>}
                <div className="timeline-news-meta">
                  <span>{importanceLabels[row.importance]}</span>
                  <span>{row.review_status === 'reviewed' ? '已审' : '草稿'}</span>
                  {row.body_review === 'pending' && <span className="timeline-pending">待核正文</span>}
                  {row.event_date && <span>事件日期 · {row.event_date}</span>}
                </div>
                <details><summary>报道详情</summary>
                  <div className="timeline-news-detail">
                    {row.title_zh && <p>{row.original_title}</p>}
                    {row.importance_reason && <p>{row.importance_reason}</p>}
                    {row.cards?.map(card => <p key={card.prompt}><strong>{card.prompt}</strong><br />
                      题面日期 · {t('timeline.date_' + card.kind)} · {card.date}</p>)}
                    {row.occurrence_number && <p>{row.occurrence_scope} · 第 {row.occurrence_number} 次</p>}
                    {row.related_news_ids?.length ? <div>关联报道 {row.related_news_ids.map(id => <button key={id} type="button"
                      className="admin-action" disabled={busy} onClick={() => void run(() => browse({ q: String(id) }, 1))}>#{id}</button>)}</div> : null}
                    {row.body_review === 'pending' && row.body_review_reason && <p>待核正文 · {row.body_review_reason}</p>}
                    {row.body_evidence && <p><strong>正文核对依据</strong> · {row.body_verified_at}<br />{row.body_evidence}</p>}
                    <small>{row.kind} · {row.event_key} · {row.origin}</small>
                  </div>
                </details>
              </li>)}
            </ul>
          ) : current && <p className="admin-empty">没有符合条件的新闻。</p>}
          {current && <SimplePager page={page} hasNext={entries.hasMore} loading={busy} onPage={next => void run(() => browse(filter, next))} />}
        </Panel>
      </div>
      <div hidden={tool !== 'import'}>
        <Panel title="导入新闻">
          <div className="timeline-import-fields">
            <label className="admin-field">选择待导入的 UTF-8 JSONL
              <input className="input" type="file" accept=".jsonl,.ndjson" disabled={busy}
                onChange={(event) => {
                  setFile(event.currentTarget.files?.[0] ?? null);
                  clearPreview();
                }} />
            </label>
            <label className="admin-field">导入方式
              <select className="input" value={mode} disabled={busy} onChange={(event) => {
                clearPreview();
                setMode(event.currentTarget.value);
              }}>
                <option value="merge">增量更新</option>
                <option value="replace">完整替换</option>
              </select>
            </label>
            <button className="btn" type="button" disabled={busy || !current || !file}
              onClick={() => void run(importPreview)}>导入预检</button>
            {busy && progress > 0 && <span role="status">已上传 {number(progress)} 篇</span>}
          </div>
          {preview && <div className="admin-callout timeline-preview">
            <strong role="status">新增 {number(preview.added)} 篇 · 更新 {number(preview.changed)} 篇 · 移除 {number(preview.removed)} 篇 · 发布后 {number(preview.total)} 篇</strong>
            <p>{distribution(preview.tiers)}</p>
            <button className="btn primary" disabled={busy} onClick={() => void run(publish)}>发布此版本</button>
          </div>}
        </Panel>
      </div>
      {tool === 'history' && <Panel title="新闻库版本">
        {history.versions.map(version => (
          <article className="timeline-version" key={version.version}>
            <div>
              <strong>{version.version === current?.version ? '当前 · ' : ''}
                {version.publishedAt ? new Date(version.publishedAt).toLocaleString() : '初始空库'} · {number(version.total)} 篇</strong>
              <div><code title={version.actor}>{version.version.slice(0, 8)}</code></div>
            </div>
            <div className="admin-panel-actions">
              <button className="btn btn-sm" disabled={busy} onClick={() => void run(() => download(version.version))}>导出</button>
              {current && version.version !== current.version && <button className="btn btn-sm" disabled={busy}
                onClick={() => void run(() => activate(version.version))}>启用此版本</button>}
            </div>
          </article>
        ))}
        <SimplePager page={historyPage} hasNext={history.hasMore} loading={busy} onPage={next => void run(() => loadHistory(next))} />
      </Panel>}
    </div>
  );
}
