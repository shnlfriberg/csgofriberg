import { useEffect, useState, type FormEvent } from 'react';
import { api, errMsg } from '../api/client';
import { Panel, SimplePager } from '../components/admin/ui';
import './news-library.css';

type Decision = 'pending' | 'approved' | 'returned';
const decisions: Record<Decision, string> = { pending: '未审核', approved: '已通过', returned: '退回待核' };
type Fact = {
  fact_id: string; topic: string; disposition: string; fact_zh: string | null; fact_en: string;
  sort_date: string; date_basis: string; evidence: string; editorial_note: string; role: string;
  prior_importance?: string | null; reviewed_importance?: string | null; review_reason?: string | null;
  evidence_level?: string | null; fact_verdict?: string | null;
  manual: { fingerprint: string; revision: number; decision: Decision };
};
type Source = {
  news_id: number; published_date: string; original_title: string; source_zh: string | null; url: string;
  topic: string; disposition: string; reason: string; origin_set: string; known_event_date: string | null;
  body_evidence: string | null; facts: Fact[];
  prior_importance?: string | null; reviewed_importance?: string | null; review_reason?: string | null;
  evidence_level?: string | null; fact_verdict?: string | null;
};
type Page = { available: false } | {
  available: true; summary: { sources: number; facts: number; lastDate: string | null };
  topics: string[]; dispositions: string[]; ratings: string[]; items: Source[]; hasMore: boolean;
};
const emptyFilter = { q: '', topic: '', disposition: '', rating: '', manual: '' };
const tier: Record<string, string> = { historical: '历史', important: '重要', general: '一般', routine: '日常', reference: '参考资料' };
const dateBasis: Record<string, string> = { report: '报道日', final: '决赛日', ranking: '榜单公布日',
  effective: '生效日', announcement: '公告日', event: '事件日' };

export function FactCatalogAdmin() {
  const [draft, setDraft] = useState(emptyFilter);
  const [query, setQuery] = useState({ ...emptyFilter, page: 1 });
  const [data, setData] = useState<Page | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    const request = new AbortController();
    setLoading(true);
    setError('');
    api.get<Page>('/admin/timeline-news/facts', { params: query, signal: request.signal })
      .then(response => { if (!request.signal.aborted) setData(response.data); })
      .catch(reason => { if (!request.signal.aborted) setError(errMsg(reason)); })
      .finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => request.abort();
  }, [query]);

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setNotice('');
    setQuery({ ...draft, q: draft.q.trim(), page: 1 });
  }
  async function decide(fact: Fact, decision: Decision) {
    setSaving(fact.fact_id);
    setNotice('');
    try {
      await api.put('/admin/timeline-news/facts/review', {
        factId: fact.fact_id, fingerprint: fact.manual.fingerprint, revision: fact.manual.revision, decision,
      });
      setNotice(decision === 'pending' ? '已重置为未审核。' : '已保存审核决定。');
      setQuery(current => ({ ...current }));
    } catch (reason) {
      if ((reason as { response?: { status?: number } })?.response?.status === 409) {
        setNotice('事实内容或审核状态已有更新，请核对最新记录后再操作。');
        setQuery(current => ({ ...current }));
      } else setNotice(errMsg(reason));
    } finally {
      setSaving('');
    }
  }
  return (
    <div className="admin-stack timeline-admin">
      {error && <div className="admin-callout is-danger" role="alert">{error}{' '}
        <button className="btn btn-sm" onClick={() => setQuery({ ...query })}>重试</button>
      </div>}
      {loading && <p className="admin-loading" role="status">正在读取事实库…</p>}
      {notice && <p className="admin-callout" role="status">{notice}</p>}
      {data?.available === false && !error && <Panel title="候选事实库">
        <p>此服务器尚未载入事实库快照。</p>
        <button className="btn" disabled={loading} onClick={() => setQuery({ ...query })}>重新读取</button>
      </Panel>}
      {data?.available && <Panel title="新闻来源与候选事实" description={
        `${data.summary.sources.toLocaleString()} 篇来源 · ${data.summary.facts.toLocaleString()} 条事实` +
        (data.summary.lastDate ? ' · 最后报道日 ' + data.summary.lastDate : '')}>
        <form className="admin-form-stack" onSubmit={search}>
          <label className="admin-field">搜索报道或事实
            <input className="input" type="search" maxLength={100} placeholder="标题、事实或新闻编号"
              value={draft.q} onChange={e => setDraft({ ...draft, q: e.target.value })} />
          </label>
          <div className="timeline-extra-filters">
            <label className="admin-field">分类
              <select className="input" value={draft.topic} onChange={e => setDraft({ ...draft, topic: e.target.value })}>
                <option value="">全部分类</option>{data.topics.map(value => <option key={value}>{value}</option>)}
              </select>
            </label>
            <label className="admin-field">收录状态
              <select className="input" value={draft.disposition} onChange={e => setDraft({ ...draft, disposition: e.target.value })}>
                <option value="">全部状态</option>{data.dispositions.map(value => <option key={value}>{value}</option>)}
              </select>
            </label>
            {data.ratings.length > 0 && <label className="admin-field">复评重要度
              <select className="input" value={draft.rating} onChange={e => setDraft({ ...draft, rating: e.target.value })}>
                <option value="">全部评级</option>{data.ratings.map(value => <option key={value} value={value}>{tier[value] || value}</option>)}
              </select>
            </label>}
            <label className="admin-field">人工审核状态
              <select className="input" value={draft.manual} onChange={e => setDraft({ ...draft, manual: e.target.value })}>
                <option value="">全部审核状态</option>{Object.entries(decisions).map(([value, label]) =>
                  <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
          </div>
          <div className="admin-panel-actions">
            <button className="btn primary" disabled={loading}>筛选</button>
            {Object.values(draft).some(Boolean) || Object.entries(query).some(([key,value]) => key !== 'page' && value) ?
              <button type="button" className="admin-action" onClick={() => {
              setDraft(emptyFilter); setQuery({ ...emptyFilter, page: 1 });
            }}>清除筛选</button> : null}
          </div>
        </form>
        {!error && <>
          {data.items.length ? <ul className="timeline-news-results" aria-label="来源检索结果">
            {data.items.map(source => <li key={source.news_id}>
              <div className="timeline-news-heading">
                <a href={source.url} target="_blank" rel="noreferrer" lang="en">#{source.news_id} {source.original_title}</a>
                <time dateTime={source.published_date}>{source.published_date}</time>
              </div>
              <div className="timeline-news-meta"><span>{source.topic}</span><span>{source.disposition}</span><span>{source.origin_set}</span></div>
              <p>{source.facts[0]?.role === '主来源' ? source.facts[0].fact_zh || source.facts[0].fact_en : source.reason}</p>
              <details><summary>{source.facts.length ? `查看 ${source.facts.length} 条事实和依据` : '查看来源依据'}</summary>
                <div className="timeline-news-detail">
                  {source.source_zh && <p>归档中文标题 · {source.source_zh}</p>}
                  {source.facts[0]?.role === '主来源' && <p>{source.reason}</p>}
                  {source.known_event_date && <p>已知事件日期 · {source.known_event_date}</p>}
                  {source.body_evidence && <p>正文依据 · {source.body_evidence}</p>}
                  {source.reviewed_importance && <div className="admin-callout">
                    <strong>来源复评 · {tier[source.reviewed_importance] || source.reviewed_importance}</strong>
                    <p>来源原评级 · {source.prior_importance ? tier[source.prior_importance] || source.prior_importance : '未评级'}</p>
                    {source.review_reason && <p>{source.review_reason}</p>}
                    {(source.evidence_level || source.fact_verdict) && <p>{[source.evidence_level, source.fact_verdict].filter(Boolean).join(' · ')}</p>}
                  </div>}
                  {source.facts.map(fact => <article key={fact.fact_id}>
                    <p><small>{fact.role === '主来源' ? '本篇提取的事实' : fact.role === '背景报道' ? '本篇提供背景的其他事实' : '其他关联事实'}</small></p>
                    <strong>{fact.fact_zh || fact.fact_en}</strong>
                    {fact.fact_zh && <p lang="en">{fact.fact_en}</p>}
                    <p>{fact.sort_date} · {dateBasis[fact.date_basis] || fact.date_basis} · {fact.topic} · {fact.disposition}</p>
                    <p>{fact.evidence}</p><p>{fact.editorial_note}</p>
                    {fact.reviewed_importance && <div className="admin-callout">
                      <strong>复评 · {tier[fact.reviewed_importance] || fact.reviewed_importance}</strong>
                      {fact.prior_importance && <p>原评级 · {tier[fact.prior_importance] || fact.prior_importance}</p>}
                      {fact.review_reason && <p>{fact.review_reason}</p>}
                      {(fact.evidence_level || fact.fact_verdict) && <p>{[fact.evidence_level, fact.fact_verdict].filter(Boolean).join(' · ')}</p>}
                    </div>}
                    <p>人工审核 · {decisions[fact.manual.decision]}</p>
                    <div className="admin-panel-actions" aria-label="审核此事实">
                      {([['approved', '通过'], ['returned', '退回待核'], ['pending', '重置审核']] as const).map(([value, label]) =>
                        <button className="btn btn-sm" key={value}
                          disabled={loading || Boolean(saving) || fact.manual.decision === value}
                          onClick={() => void decide(fact, value)}>{label}</button>)}
                    </div>
                  </article>)}
                </div>
              </details>
            </li>)}
          </ul> : <p className="admin-empty">没有符合条件的来源。</p>}
          <SimplePager page={query.page} hasNext={data.hasMore} loading={loading} onPage={page => setQuery({ ...query, page })} />
        </>}
      </Panel>}
    </div>
  );
}
