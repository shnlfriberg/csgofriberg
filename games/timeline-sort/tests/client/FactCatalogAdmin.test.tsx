import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { FactCatalogAdmin } from '../../client/admin/FactCatalogAdmin';

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('../../../../client/src/api/client', () => ({ api, errMsg: () => '请求失败' }));

it('retries a missing snapshot and searches sources and facts without changing the live catalog', async () => {
  const data = {
    available: true, summary: { sources: 2, facts: 1, lastDate: '2026-11-23' },
    topics: ['地图与图池'], dispositions: ['已入题'], ratings: ['historical'], hasMore: false,
    items: [
      { news_id: 17, source_zh: '地图更新', original_title: 'Update', url: 'https://www.hltv.org/news/17/a',
        topic: '地图与图池', disposition: '已入题', published_date:'2026-11-23',
        facts: [{ fact_id:'f17', role:'主来源', fact_zh:'地图更换', fact_en:'Map switched', evidence:'报道',
          sort_date:'2026-11-23',date_basis:'report',reviewed_importance:'historical',review_reason:'赛制影响',
          manual:{ fingerprint:'abc', revision:0, decision:'pending' } }] },
      { news_id: 18, original_title: 'Preview', url:'https://www.hltv.org/news/18/a',
        published_date:'2026-11-22',topic:'采访',disposition:'参考资料',reason:'待核原文',facts:[],
        prior_importance:'general',reviewed_importance:'reference',review_reason:'赛前采访资料' },
    ],
  };
  api.get.mockResolvedValueOnce({ data:{ available:false } }).mockResolvedValue({ data });
  render(<FactCatalogAdmin />);
  expect(await screen.findByText('此服务器尚未载入事实库快照。')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name:'重新读取' }));
  expect(await screen.findByRole('link',{name:'#17 Update'})).toBeVisible();
  expect(screen.getByText('待核原文')).toBeVisible();
  fireEvent.click(screen.getByText('查看来源依据'));
  expect(screen.getByText('来源复评 · 参考资料')).toBeVisible();
  expect(screen.getByText('来源原评级 · 一般')).toBeVisible();
  expect(screen.getByText('赛前采访资料')).toBeVisible();
  fireEvent.click(screen.getByText('查看 1 条事实和依据'));
  expect(screen.getByText('赛制影响')).toBeVisible();
  api.put.mockRejectedValueOnce({ response:{status:409} }).mockResolvedValue({});
  fireEvent.click(screen.getByRole('button',{name:'通过'}));
  expect(await screen.findByText('事实内容或审核状态已有更新，请核对最新记录后再操作。')).toBeVisible();
  await waitFor(() => expect(screen.getByRole('button',{name:'通过'})).toBeEnabled());
  fireEvent.click(screen.getByRole('button',{name:'退回待核'}));
  expect(await screen.findByText('已保存审核决定。')).toBeVisible();
  expect(api.put).toHaveBeenLastCalledWith('/admin/timeline-news/facts/review',
    { factId:'f17', fingerprint:'abc', revision:0, decision:'returned' });
  fireEvent.change(screen.getByLabelText('分类'), {target:{value:'地图与图池'}});
  fireEvent.change(screen.getByLabelText('复评重要度'), {target:{value:'historical'}});
  fireEvent.change(screen.getByLabelText('人工审核状态'), {target:{value:'returned'}});
  fireEvent.change(screen.getByLabelText('搜索报道或事实'), {target:{value:'#17'}});
  fireEvent.click(screen.getByRole('button',{name:'筛选'}));
  await waitFor(() => expect(api.get).toHaveBeenLastCalledWith('/admin/timeline-news/facts', expect.objectContaining({
    params: { q:'#17', topic:'地图与图池', disposition:'', rating:'historical', manual:'returned', page:1 },
  })));
});
