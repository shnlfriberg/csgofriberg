import { z } from 'zod';
import { db } from '../db/knex';
import { HttpError } from '../middleware/common';
import { shanghaiDay } from './shanghaiDay';

const count = z.number().int().min(0).max(10_000_000);
const instant = z.number().int().positive().max(8_640_000_000_000_000);
// Do not ingest raw logs, requests, player names, configuration or error messages.
export const scraperRunSchema = z.object({
  runId: z.string().uuid(),
  startedAt: instant,
  finishedAt: instant.nullable(),
  businessDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  stage: z.enum(['preflight', 'baseline', 'crawl', 'compare', 'submit_players', 'submit_careers', 'save_state', 'complete']),
  status: z.enum(['running', 'failed', 'completed', 'completed_with_warnings', 'partial_success']),
  total: count, processed: count, skipped: count, failed: count,
  changed: count, submitted: count, alreadyPending: count, careerReviews: count, observed: count,
}).strict().refine(r => (r.status === 'running') === (r.finishedAt === null)
  && (r.finishedAt == null || r.finishedAt >= r.startedAt)
  && (r.status === 'running' || r.status === 'failed' || r.stage === 'complete'));

type Report = z.infer<typeof scraperRunSchema>;
const minute = 60_000;
const day = 24 * 60 * minute;

export async function recordScraperRun(tokenId: number, report: Report) {
  const now = Date.now();
  if (report.startedAt > now + 5 * minute || report.startedAt < now - 2 * day ||
      (report.finishedAt ?? 0) > now + 5 * minute)
    throw new HttpError(400, 'SCRAPER_INVALID_TIME');
  const row = {
    run_id: report.runId, token_id: tokenId, started_at: report.startedAt,
    finished_at: report.finishedAt, summary: JSON.stringify(report),
  };
  // A late start retry must never reopen a finished run. Final reports can
  // also create the row if the start request was lost.
  await db('scraper_runs').insert(row).onConflict(['token_id', 'run_id'])
    .merge(['finished_at', 'summary']).whereNull('scraper_runs.finished_at')
    .where('scraper_runs.started_at', report.startedAt);
  return { dateMismatch: report.businessDay !== shanghaiDay(report.startedAt) };
}

export function describeRun(r: Report, now: number) {
  const problem = r.businessDay !== shanghaiDay(r.startedAt) ? 'dateMismatch'
    : r.status === 'running' && now - r.startedAt > 90 * minute ? 'stalled'
    : r.status === 'failed' && ['submit_players', 'submit_careers'].includes(r.stage) ? 'submissionFailed'
    : null;
  return { ...r, problem };
}

export async function scraperHistory(now = Date.now()) {
  const todayAtFour = Date.parse(shanghaiDay(now) + 'T04:00:00+08:00');
  const due = todayAtFour > now ? todayAtFour - day : todayAtFour;
  const rows = await db('scraper_runs').orderBy('started_at', 'desc').limit(30).select('summary');
  const runs = rows.map(row => describeRun(JSON.parse(row.summary), now));
  // A full recovery run also covers the day's check. Preview and targeted
  // jobs never report. Allow for startup and image pull before flagging a gap.
  return { runs, now, nextRunAt: due + day,
    missing: now >= due + 15 * minute && (!runs.length || runs[0].startedAt < due) };
}
