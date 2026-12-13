import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errMsg } from '../../../../client/src/api/client';
import { Panel, SimplePager } from '../../../../client/src/components/admin/ui';
import '../news-library.css';

type Decision = 'pending' | 'approved' | 'returned';
const decisionValues: readonly Decision[] = ['pending', 'approved', 'returned'];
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
const knownTiers = new Set(['historical', 'important', 'general', 'routine', 'reference']);
const knownDateBases = new Set(['report', 'final', 'ranking', 'effective', 'announcement', 'event']);

export function FactCatalogAdmin() {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(emptyFilter);
  const [query, setQuery] = useState({ ...emptyFilter, page: 1 });
  const [data, setData] = useState<Page | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState('');
  const [notice, setNotice] = useState('');

  const tierLabel = (value: string) => (knownTiers.has(value) ? t(`adminUi.factTier_${value}`) : value);
  const dateBasisLabel = (value: string) => (knownDateBases.has(value) ? t(`adminUi.factDateBasis_${value}`) : value);
  const decisionLabel = (value: Decision) => t(`adminUi.factDecision_${value}`);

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
      setNotice(t(decision === 'pending' ? 'adminUi.factResetDone' : 'adminUi.factDecisionSaved'));
      setQuery(current => ({ ...current }));
    } catch (reason) {
      if ((reason as { response?: { status?: number } })?.response?.status === 409) {
        setNotice(t('adminUi.factConflict'));
        setQuery(current => ({ ...current }));
      } else setNotice(errMsg(reason));
    } finally {
      setSaving('');
    }
  }
  return (
    <div className="admin-stack timeline-admin">
      {error && <div className="admin-callout is-danger" role="alert">{error}{' '}
        <button type="button" className="btn btn-sm" onClick={() => setQuery({ ...query })}>{t('common.retry')}</button>
      </div>}
      {loading && <p className="admin-loading" role="status">{t('adminUi.factLoading')}</p>}
      {notice && <p className="admin-callout" role="status">{notice}</p>}
      {data?.available === false && !error && <Panel title={t('adminUi.factTitle')}>
        <p>{t('adminUi.factUnavailable')}</p>
        <button type="button" className="btn" disabled={loading} onClick={() => setQuery({ ...query })}>{t('adminUi.factReload')}</button>
      </Panel>}
      {data?.available && <Panel title={t('adminUi.factSourcesPanel')} description={
        t('adminUi.factSummary', {
          sources: data.summary.sources.toLocaleString(),
          facts: data.summary.facts.toLocaleString(),
        }) +
        (data.summary.lastDate ? t('adminUi.factSummaryLastDate', { date: data.summary.lastDate }) : '')}>
        <form className="admin-form-stack" onSubmit={search}>
          <label className="admin-field">{t('adminUi.factSearchLabel')}
            <input className="input" type="search" maxLength={100} placeholder={t('adminUi.factSearchPlaceholder')}
              value={draft.q} onChange={e => setDraft({ ...draft, q: e.target.value })} />
          </label>
          <div className="timeline-extra-filters">
            <label className="admin-field">{t('adminUi.factTopic')}
              <select className="input" value={draft.topic} onChange={e => setDraft({ ...draft, topic: e.target.value })}>
                <option value="">{t('adminUi.factAllTopics')}</option>{data.topics.map(value => <option key={value}>{value}</option>)}
              </select>
            </label>
            <label className="admin-field">{t('adminUi.factDisposition')}
              <select className="input" value={draft.disposition} onChange={e => setDraft({ ...draft, disposition: e.target.value })}>
                <option value="">{t('adminUi.factAllDispositions')}</option>{data.dispositions.map(value => <option key={value}>{value}</option>)}
              </select>
            </label>
            {data.ratings.length > 0 && <label className="admin-field">{t('adminUi.factRating')}
              <select className="input" value={draft.rating} onChange={e => setDraft({ ...draft, rating: e.target.value })}>
                <option value="">{t('adminUi.factAllRatings')}</option>{data.ratings.map(value => <option key={value} value={value}>{tierLabel(value)}</option>)}
              </select>
            </label>}
            <label className="admin-field">{t('adminUi.factManualStatus')}
              <select className="input" value={draft.manual} onChange={e => setDraft({ ...draft, manual: e.target.value })}>
                <option value="">{t('adminUi.factAllManual')}</option>{decisionValues.map((value) =>
                  <option key={value} value={value}>{decisionLabel(value)}</option>)}
              </select>
            </label>
          </div>
          <div className="admin-panel-actions">
            <button type="submit" className="btn primary" disabled={loading}>{t('adminUi.filterSubmit')}</button>
            {Object.values(draft).some(Boolean) || Object.entries(query).some(([key, value]) => key !== 'page' && value) ?
              <button type="button" className="admin-action" onClick={() => {
              setDraft(emptyFilter); setQuery({ ...emptyFilter, page: 1 });
            }}>{t('adminUi.clearFilters')}</button> : null}
          </div>
        </form>
        {!error && <>
          {data.items.length ? <ul className="timeline-news-results" aria-label={t('adminUi.factResultsLabel')}>
            {data.items.map(source => <li key={source.news_id}>
              <div className="timeline-news-heading">
                <a href={source.url} target="_blank" rel="noreferrer" lang="en">#{source.news_id} {source.original_title}</a>
                <time dateTime={source.published_date}>{source.published_date}</time>
              </div>
              <div className="timeline-news-meta"><span>{source.topic}</span><span>{source.disposition}</span><span>{source.origin_set}</span></div>
              <p>{source.facts[0]?.role === '主来源' ? source.facts[0].fact_zh || source.facts[0].fact_en : source.reason}</p>
              <details><summary>{source.facts.length ? t('adminUi.factViewFacts', { count: source.facts.length }) : t('adminUi.factViewSource')}</summary>
                <div className="timeline-news-detail">
                  {source.source_zh && <p>{t('adminUi.factArchivedTitle', { title: source.source_zh })}</p>}
                  {source.facts[0]?.role === '主来源' && <p>{source.reason}</p>}
                  {source.known_event_date && <p>{t('adminUi.factKnownEventDate', { date: source.known_event_date })}</p>}
                  {source.body_evidence && <p>{t('adminUi.factBodyEvidence', { evidence: source.body_evidence })}</p>}
                  {source.reviewed_importance && <div className="admin-callout">
                    <strong>{t('adminUi.factSourceReview', { tier: tierLabel(source.reviewed_importance) })}</strong>
                    <p>{t('adminUi.factSourcePrior', { tier: source.prior_importance ? tierLabel(source.prior_importance) : t('adminUi.factUnrated') })}</p>
                    {source.review_reason && <p>{source.review_reason}</p>}
                    {(source.evidence_level || source.fact_verdict) && <p>{[source.evidence_level, source.fact_verdict].filter(Boolean).join(' · ')}</p>}
                  </div>}
                  {source.facts.map(fact => <article key={fact.fact_id}>
                    <p><small>{t(fact.role === '主来源' ? 'adminUi.factRolePrimary' : fact.role === '背景报道' ? 'adminUi.factRoleBackground' : 'adminUi.factRoleRelated')}</small></p>
                    <strong>{fact.fact_zh || fact.fact_en}</strong>
                    {fact.fact_zh && <p lang="en">{fact.fact_en}</p>}
                    <p>{fact.sort_date} · {dateBasisLabel(fact.date_basis)} · {fact.topic} · {fact.disposition}</p>
                    <p>{fact.evidence}</p><p>{fact.editorial_note}</p>
                    {fact.reviewed_importance && <div className="admin-callout">
                      <strong>{t('adminUi.factReviewed', { tier: tierLabel(fact.reviewed_importance) })}</strong>
                      {fact.prior_importance && <p>{t('adminUi.factPrior', { tier: tierLabel(fact.prior_importance) })}</p>}
                      {fact.review_reason && <p>{fact.review_reason}</p>}
                      {(fact.evidence_level || fact.fact_verdict) && <p>{[fact.evidence_level, fact.fact_verdict].filter(Boolean).join(' · ')}</p>}
                    </div>}
                    <p>{t('adminUi.factManualLabel', { decision: decisionLabel(fact.manual.decision) })}</p>
                    <div className="admin-panel-actions" aria-label={t('adminUi.factReviewActions')}>
                      {([
                        ['approved', 'adminUi.factActionApprove'],
                        ['returned', 'adminUi.factActionReturn'],
                        ['pending', 'adminUi.factActionReset'],
                      ] as const).map(([value, labelKey]) =>
                        <button type="button" className="btn btn-sm" key={value}
                          disabled={loading || Boolean(saving) || fact.manual.decision === value}
                          onClick={() => void decide(fact, value)}>{t(labelKey)}</button>)}
                    </div>
                  </article>)}
                </div>
              </details>
            </li>)}
          </ul> : <p className="admin-empty">{t('adminUi.factEmpty')}</p>}
          <SimplePager page={query.page} hasNext={data.hasMore} loading={loading} onPage={page => setQuery({ ...query, page })} />
        </>}
      </Panel>}
    </div>
  );
}
