import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../../src/api/client';
import i18n from '../../../src/i18n';
import { renderAtRoute } from '../../render';
import AdminScraperRuns from '../../../src/components/admin/AdminScraperRuns';

vi.mock('../../../src/api/client', () => ({ api: { get: vi.fn() } }));

const run = {
  runId: 'one', startedAt: Date.parse('2026-12-12T04:00:00+08:00'),
  finishedAt: Date.parse('2026-12-12T04:01:44+08:00'), businessDay: '2026-12-12',
  total: 669, processed: 668, skipped: 1, failed: 0, status: 'completed',
  changed: 3, submitted: 3, observed: 319, alreadyPending: 0, careerReviews: 0, problem: null,
};
const page = { nextRunAt: run.startedAt + 86400000, now: run.finishedAt, runs: [run], missing: false };

describe('admin scraper history', () => {
  beforeEach(async () => { vi.clearAllMocks(); await i18n.changeLanguage('zh'); });
  it('shows Shanghai dates, duration and separate submission and observation results', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ data: page });
    renderAtRoute(<AdminScraperRuns />);
    expect(await screen.findByText('104 秒')).toBeInTheDocument();
    expect(screen.getAllByText('成功，已提交审核')).toHaveLength(2);
    expect(screen.getAllByText('668 / 669')).toHaveLength(2);
    expect(screen.getAllByText('319')).toHaveLength(2);
    expect(screen.getByRole('link', {name:'查看变更审核'})).toHaveAttribute('href', '/admin/player-changes');
  });
  it('handles a failed load, missing reports and failed submissions', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
      data: { ...page, missing:true, runs:[{...run, status:'failed', problem:'submissionFailed'}] },
    });
    renderAtRoute(<AdminScraperRuns />);
    expect(await screen.findByRole('alert')).toHaveTextContent('无法获取运行记录');
    await userEvent.click(screen.getByRole('button', {name:'刷新记录'}));
    expect(await screen.findByRole('alert')).toHaveTextContent('15 分钟');
    expect(screen.getAllByText('已采集，提交失败')).toHaveLength(2);
  });
  it.each([['none', '成功，无数据变化'], ['dateMismatch', '核验日期与北京时间不符']])(
    'reports %s without falsely indicating a submission', async (problem, message) => {
      vi.mocked(api.get).mockResolvedValueOnce({data: {...page, runs:[{...run, changed:0,
        observed:0, submitted:0, problem:problem === 'none' ? null : problem}]}});
      renderAtRoute(<AdminScraperRuns />);
      expect(await screen.findAllByText(message)).toHaveLength(2);
    });
});
