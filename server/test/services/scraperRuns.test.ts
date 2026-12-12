import { describe, expect, it } from 'vitest';
import { shanghaiDay } from '../../src/services/shanghaiDay';
import { describeRun, scraperRunSchema } from '../../src/services/scraperRuns';

describe('daily sync reporting', () => {
  it.each(['00:00','04:00','07:59','08:00','23:59'])('uses Shanghai day at %s', clock => {
    for (const day of ['2024-02-29','2027-01-01','2026-12-12'])
      expect(shanghaiDay(Date.parse(day + 'T' + clock + ':00+08:00'))).toBe(day);
  });
  it('distinguishes stale dates, unfinished runs and rejected submissions', () => {
    const startedAt = Date.parse('2026-12-12T04:00:00+08:00');
    const run = scraperRunSchema.parse({
      runId: '230d717a-6fdc-4063-b5e4-53e2b077525a', startedAt, businessDay: '2026-12-12',
      finishedAt: null, status: 'running', stage: 'crawl', total: 669, processed: 0,
      failed: 0, skipped: 0, changed: 0, submitted: 0, alreadyPending: 0, observed: 0, careerReviews: 0,
    });
    expect(describeRun(run, startedAt).problem).toBeNull();
    expect(describeRun(run, startedAt + 91 * 60000).problem).toBe('stalled');
    expect(describeRun({ ...run, businessDay: '2026-12-11' }, startedAt).problem).toBe('dateMismatch');
    expect(describeRun({ ...run, finishedAt: startedAt, status:'failed', stage:'submit_players' }, startedAt).problem)
      .toBe('submissionFailed');
  });
});
