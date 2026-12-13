import { useEffect, useRef, useState } from "react";
import { Check, Download, Eye, Hammer, Power, RotateCcw, Send, Upload, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { api, errMsg } from "../../../../client/src/api/client";
import { requestId } from "../../../../client/src/utils/requestId";
import { currentLocale } from "../../../../client/src/i18n";
import "../style.css";
import Badge from "../../../../client/src/components/Badge";
import CareerTimeline, { type Career } from "./CareerTimeline";
import CareerPicker, { type CareerRow } from "./CareerPicker";
import type { CardTab } from "../../../../client/src/components/admin/nav";
import { Panel, SimplePager, formatDateTime } from "../../../../client/src/components/admin/ui";

type Preview = {
  before: Career | null;
  after: Career;
  added: { id: number; nickname: string }[];
  removed: { id: number; nickname: string }[];
};
type Review = {
  id: string;
  player_id: number;
  status: string;
  payload: string;
  expected_revision: number;
  invalidPayload?: boolean;
};
type ReviewStatus = 'pending' | 'conflict';
type Graphs = {
  catalog: { revision: number; enabled: boolean; graph_version: string | null } & Partial<Record<'practice_enabled' | 'daily_enabled' | 'friend_enabled' | 'ranked_enabled', boolean>>;
  graphs: { version: string; source_revision: number; created_at: number; source_hash?: string | null; published_at?: number | null }[];
  events?: { id: string; action: string; actor: number | null; payload: string; created_at: number }[];
  monitoring?: unknown;
  outbox: { match_id: string; error: string }[];
  jobs?: { id: string; status: string; result: string | null }[];
};
const SCENES = ['practice', 'daily', 'friend', 'ranked'] as const;
const REVIEW_PAGE = 50;

/** Card Link data administration: careers, the career review queue and graph versions. */
export default function AdminCardLink({ tab = "careers" }: { tab?: CardTab }) {
  const { t } = useTranslation();
  const tr = (k: string) => t(`card.${k}`);
  const locale = currentLocale();
  const [players, setPlayers] = useState<CareerRow[]>([]);
  const [reviews, setReviews] = useState<Review[]>([]);
  const [graphs, setGraphs] = useState<Graphs | null>(null);
  const [selected, setSelected] = useState<CareerRow | null>(null);
  const [draft, setDraft] = useState("");
  const [draftRevision, setDraftRevision] = useState(0);
  const [drafts, setDrafts] = useState<Record<number, { text: string; revision: number }>>({});
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [working, setWorking] = useState(false);
  const [loadingTab, setLoadingTab] = useState(false);
  const busy = working || loadingTab;
  const [page, setPage] = useState(0);
  const [reviewStatus, setReviewStatus] = useState<ReviewStatus>('pending');
  const [reviewTotal, setReviewTotal] = useState(0);
  const reviewRequest = useRef(0);
  const [previews, setPreviews] = useState<Record<string, Preview>>({});
  const [rollbackReason, setRollbackReason] = useState('');
  const busyRef = useRef(false);
  const importFile = useRef<HTMLInputElement>(null);
  const [checked, setChecked] = useState<string[]>([]);

  const run = async (fn: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setWorking(true);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof SyntaxError ? e.message : errMsg(e));
    } finally {
      busyRef.current = false;
      setWorking(false);
    }
  };
  const loadCareers = async () => {
    const { data } = await api.get<CareerRow[]>("/admin/card-link/careers");
    setPlayers(data);
    setSelected(old => old ? data.find(p => p.playerId === old.playerId) ?? null : null);
  };
  const loadReviews = async (p = page, status = reviewStatus) => {
    const request = ++reviewRequest.current;
    const response = await api.get<Review[]>("/admin/card-link/reviews", { params: { page: p, status } });
    if (request !== reviewRequest.current) return;
    setReviews(response.data);
    setPage(Number(response.headers['x-review-page']));
    setReviewTotal(Number(response.headers['x-total-count']));
    setReviewStatus(status);
    setPreviews({});
    setChecked([]);
  };
  const loadGraphs = async () =>
    setGraphs((await api.get<Graphs>("/admin/card-link/graphs")).data);

  // Each tool refreshes its data when opened (careers also feed reviewer names).
  useEffect(() => {
    let active = true;
    setLoadingTab(true);
    setError('');
    setNotice('');
    const request = tab === 'reviews' ? Promise.all([loadReviews(), loadCareers()])
      : tab === 'careers' ? loadCareers() : loadGraphs();
    void request.catch(e => { if (active) setError(errMsg(e)); })
      .finally(() => { if (active) setLoadingTab(false); });
    return () => { active = false; reviewRequest.current++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const choose = (p: CareerRow) => {
    if (selected?.playerId === p.playerId) return;
    if (selected) setDrafts(old => ({ ...old, [selected.playerId]: { text: draft, revision: draftRevision } }));
    setSelected(p);
    setDraftRevision(drafts[p.playerId]?.revision ?? p.revision);
    setDraft(drafts[p.playerId]?.text ?? JSON.stringify(p.career ?? {
      personKey: "", page: "", sourceRevision: "manual", observedAt: new Date().toISOString().slice(0, 10), aliases: [], tenures: [], locked: true,
    }, null, 2));
  };

  const sceneOn = (scene: typeof SCENES[number]) => {
    const value = graphs?.catalog[`${scene}_enabled`];
    return value == null || Boolean(value);
  };

  return (
    <section className="cl-admin" aria-label={tr("admin")}>
      {error && <p role="alert" className="location-alert">{error}</p>}
      {notice && <p role="status" className="admin-callout">{notice}</p>}
      {tab === "careers" && <div className="admin-panel-actions">
        <button className="btn btn-sm" disabled={busy} onClick={() => importFile.current?.click()}>
          <Upload size={15} />{tr("careerView.importFile")}
        </button>
        <input ref={importFile} hidden type="file" accept=".json,application/json" onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void run(async () => {
            const rows = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
            const { data } = await api.post<{ pending: number; conflict: number; unchanged: number; alreadyQueued: number }>("/admin/card-link/careers/import", rows, { timeout: 120_000 });
            setNotice(t("card.careerView.importResult", data));
          });
        }} />
        <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => run(async () => {
          const { data } = await api.get("/admin/card-link/careers/export", { timeout: 120_000 });
          const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
          const link = document.createElement("a");
          link.href = url;
          link.download = "card-link-careers.json";
          document.body.appendChild(link);
          try { link.click(); } finally { link.remove(); URL.revokeObjectURL(url); }
        })}><Download size={15} />{tr("careerView.exportFile")}</button>
      </div>}

      <div className="cl-career-workspace" hidden={tab !== "careers"}>
        <div className="admin-panel cl-career-picker-panel">
          <CareerPicker players={players} selectedId={selected?.playerId} onSelect={choose} />
        </div>
        <div className="cl-career-detail">
          {!selected ? (
            <div className="admin-panel"><p className="admin-empty">{tr("careerView.chooseHint")}</p></div>
          ) : (
            <Panel
              id="cl-career-title"
              title={selected.nickname}
              description={`#${selected.playerId} · v${selected.revision} · ${tr("careerView.approved")}`}
            >
              <CareerTimeline career={selected.career} />
              <details className="cl-career-editor">
                <summary>{tr("careerView.edit")} · v{draftRevision}</summary>
                <p className="admin-help">{tr("careerView.draftNote")}</p>
                <textarea
                  className="input admin-code-input"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  aria-label={tr("careers")}
                />
                <div className="admin-form-actions">
                  <button
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        await api.post("/admin/card-link/careers", {
                          playerId: selected.playerId,
                          expectedRevision: draftRevision,
                          career: JSON.parse(draft),
                          requestId: requestId(),
                        });
                        await loadReviews();
                        setNotice(t("adminUi.careerSubmitted"));
                      })
                    }
                  >
                    <Send size={15} aria-hidden="true" />{tr("save")}
                  </button>
                </div>
              </details>
            </Panel>
          )}
        </div>
      </div>

      {tab === "reviews" && (
        <Panel id="cl-reviews-title" title={tr("reviews")} flush>
          <div className="admin-panel-actions" role="group" aria-label={t('admin.playerChangeStatusLabel')}>
            {(['pending', 'conflict'] as const).map(status => <button key={status} type="button"
              className="btn btn-ghost btn-sm" disabled={busy} aria-pressed={reviewStatus === status}
              onClick={() => run(() => loadReviews(0, status))}>
              {t(status === 'pending' ? 'adminUi.reviewPending' : 'adminUi.reviewConflict')}
            </button>)}
            <span>{t('admin.totalPlayerChanges', { count: reviewTotal })}</span>
          </div>
          {reviews.some(r => r.status === 'pending') && <div className="admin-panel-actions">
            <label><input type="checkbox" disabled={busy} checked={checked.length > 0 && checked.length === reviews.filter(r => r.status === 'pending').length}
              onChange={e => setChecked(e.target.checked ? reviews.filter(r => r.status === 'pending').map(r => r.id) : [])} />
              {t('admin.selectAllPlayerChanges')}</label>
            <button className="btn btn-sm" disabled={busy || !checked.length} onClick={() => run(async () => {
              const { data } = await api.post<{ approved: number; conflict: number; skipped: number }>('/admin/card-link/reviews/approve-batch', { ids: checked });
              setNotice(t('card.careerView.batchResult', data));
              await loadReviews();
              await loadCareers();
            })}>{t('admin.approveSelectedChanges', { count: checked.length })}</button>
          </div>}
          {!reviews.length ? <p className="admin-empty">{busy ? t("common.loading") : tr("careerView.noReviews")}</p> : (
            <div className="cl-review-list">
              {reviews.map((r) => {
                const payload = r.invalidPayload ? null : JSON.parse(r.payload) as Career;
                const preview = previews[r.id];
                return (
                  <article className="cl-review" key={r.id}>
                    <header className="cl-review-head">
                      <div>
                        {r.status === 'pending' && <input type="checkbox" disabled={busy} checked={checked.includes(r.id)}
                          aria-label={t('admin.selectPlayerChange', { player: players.find(p => p.playerId === r.player_id)?.nickname ?? r.player_id, field: tr('careers') })}
                          onChange={e => {
                            const selected = e.target.checked;
                            setChecked(ids => selected ? [...ids, r.id] : ids.filter(id => id !== r.id));
                          }} />}
                        <strong>{players.find(p => p.playerId === r.player_id)?.nickname ?? `#${r.player_id}`}</strong>
                        <span className="admin-badges">
                          <span className="admin-mono">#{r.player_id} · v{r.expected_revision}</span>
                          <Badge text={t(r.status === "conflict" ? "adminUi.reviewConflict" : "adminUi.reviewPending")} color={r.status === "conflict" ? "gray" : "amber"} />
                        </span>
                      </div>
                      <div className="admin-panel-actions">
                        <button
                          className="btn btn-ghost btn-sm"
                          disabled={busy || r.invalidPayload}
                          onClick={() => run(async () => {
                            const data = (await api.get<Preview>(`/admin/card-link/reviews/${r.id}/preview`)).data;
                            setPreviews((old) => ({ ...old, [r.id]: data }));
                          })}
                        >
                          <Eye size={15} aria-hidden="true" />{tr("preview")}
                        </button>
                        <button
                          className="btn btn-ghost btn-sm"
                          disabled={busy}
                          onClick={() => run(async () => {
                            await api.post(`/admin/card-link/reviews/${r.id}`, { approve: false });
                            await loadReviews();
                          })}
                        >
                          <X size={15} aria-hidden="true" />{tr("reject")}
                        </button>
                        <button
                          className="btn btn-sm"
                          disabled={busy || r.invalidPayload}
                          onClick={() => run(async () => {
                            const { data } = await api.post<{ status: string }>(`/admin/card-link/reviews/${r.id}`, { approve: true });
                            setNotice(t('card.careerView.batchResult', { approved: Number(data.status === 'approved'),
                              conflict: Number(data.status === 'conflict'), skipped: Number(!['approved', 'conflict'].includes(data.status)) }));
                            await loadReviews();
                            await loadCareers();
                          })}
                        >
                          <Check size={15} aria-hidden="true" />{tr("approve")}
                        </button>
                      </div>
                    </header>
                    {preview && (
                      <div className="admin-callout cl-review-preview">
                        <p><strong>＋</strong> {preview.added.map((p) => p.nickname).join(", ") || "—"}</p>
                        <p><strong>−</strong> {preview.removed.map((p) => p.nickname).join(", ") || "—"}</p>
                        <details>
                          <summary>{tr("preview")}</summary>
                          <CareerTimeline career={preview.before} />
                        </details>
                      </div>
                    )}
                    {payload ? <CareerTimeline career={payload} /> : <p role="alert">{tr('careerView.invalidPayload')}</p>}
                    <details className="cl-review-json">
                      <summary>JSON</summary>
                      <pre>{payload ? JSON.stringify(payload, null, 2) : r.payload}</pre>
                    </details>
                  </article>
                );
              })}
            </div>
          )}
          {reviewTotal > REVIEW_PAGE && (
            <SimplePager
              page={page + 1}
              hasNext={(page + 1) * REVIEW_PAGE < reviewTotal}
              loading={busy}
              onPage={(next) => run(async () => {
                await loadReviews(next - 1);
              })}
            />
          )}
        </Panel>
      )}

      {tab === "graphs" && graphs && (
        <div className="admin-stack">
          <Panel
            id="cl-graph-status"
            title={t("adminUi.graphStatus")}
            actions={(
              <>
                <button
                  className="btn btn-ghost btn-sm"
                  disabled={busy}
                  onClick={() => run(async () => {
                    await api.post("/admin/card-link/enabled", { enabled: !graphs.catalog.enabled });
                    await loadGraphs();
                  })}
                >
                  <Power size={15} aria-hidden="true" />{tr(graphs.catalog.enabled ? "disabled" : "enabled")}
                </button>
                <button
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => run(async () => {
                    await api.post("/admin/card-link/build", {});
                    await loadGraphs();
                  })}
                >
                  <Hammer size={15} aria-hidden="true" />{tr("build")}
                </button>
              </>
            )}
          >
            <div className="cl-graph-status">
              <dl className="admin-kv">
                <dt>{t("adminUi.graphCatalog")}</dt><dd>v{graphs.catalog.revision}</dd>
                <dt>{t("adminUi.graphPublished")}</dt><dd className="admin-mono">{graphs.catalog.graph_version?.slice(0, 16) ?? "—"}</dd>
                <dt>{tr("graphs")}</dt>
                <dd><Badge text={graphs.catalog.enabled ? t("adminUi.enabledState") : t("adminUi.disabledState")} color={graphs.catalog.enabled ? "green" : "gray"} /></dd>
              </dl>
              <fieldset className="cl-scene-switches" disabled={busy}>
                <legend>{tr("sceneAccess")}</legend>
                {SCENES.map(scene => (
                  <label className="admin-switch" key={scene}>
                    <input
                      type="checkbox"
                      checked={sceneOn(scene)}
                      onChange={e => {
                        const enabled = e.target.checked;
                        void run(async () => {
                          await api.post('/admin/card-link/enabled', { scenes: { [scene]: enabled } });
                          await loadGraphs();
                        });
                      }}
                    />
                    <span>{tr(scene)}</span>
                  </label>
                ))}
              </fieldset>
            </div>
            {!!graphs.jobs?.length && (
              <ul className="admin-status-list cl-graph-jobs" aria-label={t("adminUi.graphJobs")}>
                {graphs.jobs.map((j) => <li key={j.id}><span className="admin-mono">{j.id}</span><span>{j.status}{j.result ? ` · ${j.result}` : ''}</span></li>)}
              </ul>
            )}
          </Panel>

          <Panel
            id="cl-graph-versions"
            title={t("adminUi.graphVersions")}
            flush
            actions={(
              <label className="admin-filter cl-rollback-reason">
                <span>{tr('rollbackReason')}</span>
                <input className="input" value={rollbackReason} maxLength={300} onChange={e => setRollbackReason(e.target.value)} />
              </label>
            )}
          >
            <div className="admin-table">
              <div>
                <table className="cl-graph-table">
                  <thead>
                    <tr>
                      <th>{t("adminUi.versionDetails")}</th>
                      <th>{t("adminUi.graphSource")}</th>
                      <th>{t("adminUi.graphBuiltAt")}</th>
                      <th>{t("adminUi.statusColumn")}</th>
                      <th>{t("admin.actions")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {graphs.graphs.map((g) => {
                      const live = g.version === graphs.catalog.graph_version;
                      return (
                        <tr key={g.version}>
                          <td><code className="admin-mono">{g.version.slice(0, 16)}</code></td>
                          <td className="admin-num">v{g.source_revision}</td>
                          <td>{g.created_at ? formatDateTime(Number(g.created_at), locale) : "—"}</td>
                          <td>
                            {live
                              ? <Badge text={t("adminUi.graphLive")} color="green" />
                              : g.published_at ? <Badge text={tr("publish")} color="gray" /> : <span className="muted">—</span>}
                          </td>
                          <td>
                            <span className="admin-row-actions">
                              <button
                                className="admin-action"
                                disabled={busy || !g.source_hash || g.source_revision !== graphs.catalog.revision}
                                onClick={() => run(async () => {
                                  await api.post("/admin/card-link/publish", { version: g.version });
                                  await loadGraphs();
                                })}
                              >
                                {tr("publish")}
                              </button>
                              {!!g.published_at && !live && (
                                <button
                                  className="admin-action is-danger"
                                  disabled={busy || !rollbackReason.trim()}
                                  title={rollbackReason.trim() ? undefined : tr('rollbackReason')}
                                  onClick={() => void run(async () => {
                                    await api.post('/admin/card-link/rollback', { version: g.version, expectedVersion: graphs.catalog.graph_version, reason: rollbackReason.trim() });
                                    setRollbackReason('');
                                    await loadGraphs();
                                  })}
                                >
                                  <RotateCcw size={14} aria-hidden="true" />{tr('rollback')}
                                </button>
                              )}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </Panel>

          {graphs.outbox.length > 0 && (
            <Panel id="cl-graph-outbox" title={t("adminUi.graphOutbox")} flush>
              <ul className="admin-status-list cl-outbox-list">
                {graphs.outbox.map((o) => (
                  <li key={o.match_id}>
                    <span><code className="admin-mono">{o.match_id}</code> · {o.error}</span>
                    <button
                      className="admin-action"
                      disabled={busy}
                      onClick={() => run(async () => {
                        await api.post(`/admin/card-link/outbox/${o.match_id}/retry`, {});
                        await loadGraphs();
                      })}
                    >
                      {tr("retry")}
                    </button>
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          <Panel id="cl-graph-log" title={tr('operationLog')}>
            {graphs.events?.length ? (
              <ul className="admin-status-list cl-event-list">
                {graphs.events.map(e => (
                  <li key={e.id}>
                    <span>{formatDateTime(Number(e.created_at), locale)} · {e.action} · #{e.actor ?? '—'}</span>
                    <code className="admin-mono">{e.payload}</code>
                  </li>
                ))}
              </ul>
            ) : <p className="admin-help">—</p>}
            {graphs.monitoring != null && (
              <details className="cl-monitoring">
                <summary>{tr('monitoring')}</summary>
                <pre>{JSON.stringify(graphs.monitoring, null, 2)}</pre>
              </details>
            )}
          </Panel>
        </div>
      )}
      {tab === "graphs" && !graphs && !error && <p className="admin-loading" role="status">{t("common.loading")}</p>}
    </section>
  );
}
