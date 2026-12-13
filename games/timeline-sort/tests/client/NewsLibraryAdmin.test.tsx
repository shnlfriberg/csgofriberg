import { fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { NewsLibraryAdmin } from '../../client/admin/NewsLibraryAdmin';
import { renderWithProviders } from '../../../../client/test/render';

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock('../../../../client/src/api/client', () => ({ api, errMsg: () => '请求失败' }));
vi.mock('../../../../client/src/api/pow', () => ({ ensurePow: vi.fn() }));

const path = '/admin/timeline-news';
const tiers = { historical: 1, important: 0, general: 0, routine: 0, reference: 0 };
const row = {
  news_id: 46, url: 'https://www.hltv.org/news/46/test', original_title: 'Original title',
  published_date: '2020-05-04', title_zh: '中文标题', event_key: 'event-key', event_zh: '事件经过',
  event_date: null, kind: 'report', importance: 'historical', importance_reason: '赛制发生变化',
  review_status: 'reviewed', origin: 'test',
};

it('opens the admin library, filters reports, previews a UTF-8 file and publishes only when requested', async () => {
  let revision = 1;
  api.get.mockImplementation(async (url: string) => {
    switch (url) {
      case path: return { data: { version: 'active-version', revision, total: 1, tiers } };
      case path + '/entries': return { data: { items: [row], hasMore: false } };
      case path + '/versions': return { data: { versions: [], hasMore: false } };
      default: throw new Error('Unexpected API request');
    }
  });
  api.put.mockResolvedValue({ data: { received: 1 } });
  api.post.mockImplementation(async (url: string) => {
    if (url === path + '/imports') return { data: { version: 'staged-version' } };
    if (url.endsWith('/preview')) return { data: { version: 'staged-version', added: 1, changed: 0, removed: 1, total: 1, tiers } };
    if (url.endsWith('/publish')) {
      revision++;
      return { data: { unchanged: false } };
    }
    throw new Error('Unexpected API request');
  });

  renderWithProviders(<NewsLibraryAdmin />);
  const article = await screen.findByRole('link', { name: '#46 中文标题' });
  expect(article).toHaveAttribute('href', row.url);
  fireEvent.click(screen.getByText('报道详情'));
  expect(screen.getByText(row.original_title)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('搜索'), { target: { value: 'event-key' } });
  fireEvent.click(screen.getByRole('button', { name: '更多筛选' }));
  expect(screen.getByRole('option', { name: '采访等废旧资料' })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('重要度'), { target: { value: 'historical' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选' }));
  await waitFor(() => expect(api.get).toHaveBeenCalledWith(path + '/entries', {
    params: { version: 'active-version', q: 'event-key', importance: 'historical', dateField: 'published', page: 1 },
  }));

  fireEvent.click(screen.getByRole('button', { name: '导入新闻' }));
  const bytes = new TextEncoder().encode(JSON.stringify(row) + '\n');
  const file = new File([], 'import.jsonl', { type: 'application/x-ndjson' });
  Object.defineProperty(file, 'stream', { value: () => new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
      controller.close();
    },
  }) });
  await waitFor(() => expect(screen.getByLabelText('选择待导入的 UTF-8 JSONL')).toBeEnabled());
  fireEvent.change(screen.getByLabelText('选择待导入的 UTF-8 JSONL'), { target: { files: [file] } });
  fireEvent.change(screen.getByLabelText('导入方式'), { target: { value: 'replace' } });
  fireEvent.click(screen.getByRole('button', { name: '导入预检' }));
  const publish = await screen.findByRole('button', { name: '发布此版本' });
  expect(screen.getByText(/移除 1 篇/)).toBeInTheDocument();
  expect(api.post).toHaveBeenCalledWith(path + '/imports', { revision: 1, mode: 'replace' });
  expect(api.put).toHaveBeenCalledWith(path + '/imports/staged-version/chunks/0', { rows: [row] }, { timeout: 60_000 });
  expect(api.post.mock.calls.map(([url]) => url)).toEqual([path + '/imports', path + '/imports/staged-version/preview']);
  fireEvent.click(publish);
  expect(await screen.findByText('新闻事件库已发布。')).toBeInTheDocument();
  expect(api.post).toHaveBeenLastCalledWith(path + '/imports/staged-version/publish', undefined, { timeout: 120_000 });
});

it('confirms activating a previous version via ConfirmDialog instead of window.confirm', async () => {
  const nativeConfirm = vi.spyOn(window, 'confirm');
  api.get.mockImplementation(async (url: string) => {
    switch (url) {
      case path: return { data: { version: 'active-version', revision: 2, total: 1, tiers } };
      case path + '/entries': return { data: { items: [row], hasMore: false } };
      case path + '/versions': return {
        data: {
          versions: [
            { version: 'active-version', total: 1, tiers, added: 1, changed: 0, removed: 0, actor: 'admin', publishedAt: 2000 },
            { version: 'older-version', total: 1, tiers, added: 1, changed: 0, removed: 0, actor: 'admin', publishedAt: 1000 },
          ],
          hasMore: false,
        },
      };
      default: throw new Error('Unexpected API request');
    }
  });
  api.post.mockResolvedValue({ data: {} });

  renderWithProviders(<NewsLibraryAdmin />);
  await screen.findByRole('link', { name: '#46 中文标题' });
  fireEvent.click(screen.getByRole('button', { name: '新闻库版本' }));
  fireEvent.click(await screen.findByRole('button', { name: '启用此版本' }));

  const dialog = await screen.findByRole('alertdialog');
  expect(dialog).toBeInTheDocument();
  expect(nativeConfirm).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(api.post).not.toHaveBeenCalledWith(path + '/activate', expect.anything());

  fireEvent.click(screen.getByRole('button', { name: '启用此版本' }));
  const secondDialog = await screen.findByRole('alertdialog');
  const confirmButtons = secondDialog.querySelectorAll('button');
  fireEvent.click(confirmButtons[confirmButtons.length - 1]);

  expect(await screen.findByText('已启用历史版本。')).toBeInTheDocument();
  expect(api.post).toHaveBeenCalledWith(path + '/activate', { version: 'older-version', revision: 2 });
});
