import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { api } from '../../api/client';
import { currentLocale } from '../../i18n';
import DataTable, { type Column } from '../DataTable';
import { Panel, StatCard } from './ui';
import './scraperRuns.css';

type Run = {
  runId: string; startedAt: number; finishedAt: number | null; businessDay: string;
  status: 'running' | 'failed' | 'completed' | 'completed_with_warnings' | 'partial_success';
  problem: 'stalled' | 'dateMismatch' | 'submissionFailed' | null;
  total: number; processed: number; skipped: number; failed: number;
  changed: number; submitted: number; alreadyPending: number; careerReviews: number; observed: number;
};
type History = { now: number; nextRunAt: number; missing: boolean; runs: Run[] };

function status(run: Run) {
  if (run.problem) return run.problem;
  if (run.status !== 'completed') return run.status;
  if (run.submitted || run.careerReviews) return 'queued';
  return run.observed || run.changed || run.alreadyPending ? 'unchanged' : 'none';
}

export default function AdminScraperRuns() {
  const { t } = useTranslation();
  const [data, setData] = useState<History>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    try {
      const response = await api.get<History>('/admin/scraper-runs', { signal: controller.signal });
      if (!controller.signal.aborted) {
        setData(response.data);
        setError(false);
      }
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false);
        active.current = null;
      }
    }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 30_000);
    return () => { window.clearInterval(timer); active.current?.abort(); active.current = null; };
  }, [refresh]);

  const date = new Intl.DateTimeFormat(currentLocale(), {
    timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23',
  });
  const label = (key: string) => t('adminUi.run' + key);
  const run = data?.runs[0];
  const coverage = (r: Run) => r.processed + ' / ' + r.total;
  const state = (r: Run) => {
    const tone = r.problem || r.status === 'failed' ? 'danger' : r.status === 'completed' ? 'success'
      : r.status === 'running' ? 'primary' : 'warning';
    return <span className={'scraper-state is-' + tone}>{label('_' + status(r))}</span>;
  };
  const columns: Column<Run>[] = [
    { key: 'startedAt', title: label('Started'), render: r => date.format(r.startedAt) },
    { key: 'businessDay', title: label('Date') },
    { key: 'status', title: label('Status'), render: state },
    { key: 'duration', title: label('Duration'), render: r => t('adminUi.runSeconds', {
      count: Math.max(0, Math.round(((r.finishedAt ?? data!.now) - r.startedAt) / 1000)),
    }) },
    { key: 'processed', title: label('Coverage'), render: coverage },
    { key: 'skipped', title: label('Skipped') },
    { key: 'failed', title: label('Failed') },
    { key: 'changed', title: label('Changes') },
    { key: 'submitted', title: label('Submitted') },
    { key: 'alreadyPending', title: label('Pending') },
    { key: 'careerReviews', title: label('Careers') },
    { key: 'observed', title: label('Observed') },
  ];
  return <div className="admin-dashboard scraper-runs">
    {error && <p role="alert" className="scraper-state is-danger">{label('Error')}</p>}
    {data?.missing && <p role="alert" className="scraper-state is-danger">{label('Missing')}</p>}
    {run && <div className="admin-stat-grid">
      <StatCard label={label('Status')} value={state(run)} hint={date.format(run.startedAt)} />
      <StatCard label={label('Coverage')} value={coverage(run)} tone={run.failed ? 'warning' : 'default'}
        hint={label('Skipped') + ' ' + run.skipped + ' · ' + label('Failed') + ' ' + run.failed} />
      <StatCard label={label('Submitted')} value={run.submitted} tone="primary"
        hint={label('Changes') + ' ' + run.changed + ' · ' + label('Pending') + ' ' + run.alreadyPending} />
      <StatCard label={label('Observed')} value={run.observed} hint={label('Careers') + ' ' + run.careerReviews} />
    </div>}
    <Panel title={label('History')} description={data && label('Next') + ' · ' + date.format(data.nextRunAt)}
      actions={<>
        <Link className="btn btn-ghost btn-sm" to="/admin/player-changes">{label('Reviews')}</Link>
        <button className="btn btn-sm" disabled={busy} onClick={() => void refresh()}>
          <RefreshCw size={14} aria-hidden="true" />{label('Refresh')}
        </button>
      </>}>
      <DataTable columns={columns} rows={data?.runs ?? []} rowKey={r => r.runId}
        loading={busy && !data} empty={error ? '—' : label('Empty')} />
    </Panel>
  </div>;
}
