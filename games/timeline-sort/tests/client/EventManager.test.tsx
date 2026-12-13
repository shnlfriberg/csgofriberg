import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../../../../client/test/render';
import i18n from '../../../../client/src/i18n';
import EventManager from '../../client/admin/EventManager';

const api = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock('../../../../client/src/api/client', () => ({ api, errMsg: () => '读取失败' }));
const path = '/admin/timeline-sort/events';
const row = { id: 'test/42', date: '2025-05-01', text_cn: '红队夺冠', text_en: 'Red win',
  importance: 'general', category: 'team_event', news_url: null, enabled: true };
const page = (revision = 4, items = [row], playableCount = 1424) => ({ data: { revision, page: 1, pageSize: 25, total: items.length, items, playableCount } });
beforeEach(() => {
  vi.resetAllMocks();
  api.get.mockResolvedValue(page());
});

it('saves only changed fields against the opened revision and refreshes the active filters', async () => {
  api.patch.mockResolvedValue({ data: { revision: 5 } });
  const changed = vi.fn();
  window.addEventListener('timeline-catalog-changed', changed, { once: true });
  renderWithProviders(<EventManager />);
  await screen.findByText('红队夺冠');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: ' Red ' } });
  fireEvent.change(screen.getByLabelText('状态'), { target: { value: 'enabled' } });
  await waitFor(() => expect(api.get).toHaveBeenLastCalledWith(path, expect.objectContaining({
    params: expect.objectContaining({ q: 'Red', status: 'enabled', page: 1 }),
  })));
  fireEvent.click(screen.getByRole('button', { name: '编辑' }));
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.change(dialog.getByLabelText('中文题面'), { target: { value: '红队在 2025 年夺冠' } });
  fireEvent.click(dialog.getByText('保存修改'));
  expect(dialog.getByRole('alert')).toHaveTextContent('移除');
  expect(api.patch).not.toHaveBeenCalled();
  fireEvent.change(dialog.getByLabelText('中文题面'), { target: { value: '红队赢得首冠' } });
  fireEvent.change(dialog.getByLabelText('英文题面'), { target: { value: 'Red win their first title' } });
  fireEvent.change(dialog.getByLabelText('排序日期'), { target: { value: '2025-05-02' } });
  fireEvent.change(dialog.getByLabelText('事件重要度'), { target: { value: 'important' } });
  fireEvent.click(dialog.getByText('保存修改'));
  await screen.findByText('已保存事件修改。');
  expect(api.patch).toHaveBeenCalledWith(path + '/test%2F42', { revision: 4, text_cn: '红队赢得首冠',
    text_en: 'Red win their first title', date: '2025-05-02', importance: 'important' });
  expect(changed).toHaveBeenCalledTimes(1);
  expect(api.get).toHaveBeenLastCalledWith(path, expect.objectContaining({
    params: expect.objectContaining({ q: 'Red', status: 'enabled' }),
  }));
});

it('keeps unsaved text after a conflict and requires review before retrying on the new revision', async () => {
  api.patch.mockRejectedValueOnce({ isAxiosError: true, response: { data: { code: 'STALE_ROUND' } } })
    .mockResolvedValueOnce({ data: { revision: 6 } });
  renderWithProviders(<EventManager />);
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
  const draft = screen.getByLabelText('中文题面');
  fireEvent.change(draft, { target: { value: '我的修改' } });
  api.get.mockResolvedValue(page(5, [{ ...row, text_cn: '他人最新修改' }]));
  fireEvent.click(screen.getByText('保存修改'));
  await screen.findByText('以当前版本重新编辑');
  expect(screen.getByText('保存修改')).toBeDisabled();
  expect(draft).toHaveValue('我的修改');
  expect(within(screen.getByRole('dialog')).getByText('他人最新修改')).toBeInTheDocument();
  fireEvent.click(screen.getByText('以当前版本重新编辑'));
  expect(draft).toHaveValue('他人最新修改');
  fireEvent.change(draft, { target: { value: '已核对的题面' } });
  fireEvent.click(screen.getByText('保存修改'));
  await screen.findByText('已保存事件修改。');
  expect(api.patch).toHaveBeenLastCalledWith(path + '/test%2F42', { revision: 5, text_cn: '已核对的题面' });
});

it('switches status and requires the delete confirmation, using the latest revision each time', async () => {
  renderWithProviders(<EventManager />);
  await screen.findByText('红队夺冠');
  expect(screen.getByText('正式题库可抽取 1,424 张事件卡')).toBeVisible();
  api.get.mockResolvedValue(page(5, [{ ...row, enabled: false }], 1423));
  fireEvent.click(screen.getByRole('button', { name: '停用' }));
  await screen.findByRole('button', { name: '启用' });
  expect(screen.getByText('正式题库可抽取 1,423 张事件卡')).toBeVisible();
  expect(api.patch).toHaveBeenLastCalledWith(path + '/test%2F42', { revision: 4, enabled: false });
  api.get.mockResolvedValue(page(6));
  fireEvent.click(screen.getByRole('button', { name: '启用' }));
  await screen.findByRole('button', { name: '停用' });
  expect(api.patch).toHaveBeenLastCalledWith(path + '/test%2F42', { revision: 5, enabled: true });
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByText('取消'));
  expect(api.delete).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  api.get.mockResolvedValue(page(7, []));
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByText('确认删除'));
  await screen.findByText('没有符合条件的事件');
  expect(api.delete).toHaveBeenCalledWith(path + '/test%2F42', { data: { revision: 6 } });
});

it('moves to the preceding page after the final item is removed by another admin', async () => {
  api.get.mockResolvedValue({ data: { ...page().data, total: 26 } });
  renderWithProviders(<EventManager />);
  fireEvent.click(await screen.findByRole('button', { name: '下一页' }));
  await waitFor(() => expect(api.get).toHaveBeenLastCalledWith(path, expect.objectContaining({
    params: expect.objectContaining({ page: 2 }),
  })));
  api.get.mockResolvedValue({ data: { ...page(5).data, total: 25 } });
  act(() => { window.dispatchEvent(new Event('timeline-catalog-changed')); });
  await waitFor(() => expect(api.get).toHaveBeenLastCalledWith(path, expect.objectContaining({
    params: expect.objectContaining({ page: 1 }),
  })));
  expect(screen.getByRole('button', { name: '下一页' })).toBeDisabled();
});

it.each([
  ['en', 'Search prompts or event IDs', 'Edit catalog event', 'Chinese prompt'],
  ['ja', '問題文またはイベントIDで検索', 'イベントを編集', '中国語の問題文'],
])('uses the %s labels in the list and editor', async (language, placeholder, title, label) => {
  try {
    await i18n.changeLanguage(language);
    renderWithProviders(<EventManager />);
    expect(screen.getByRole('searchbox', { name: placeholder })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('admin.edit') }));
    expect(within(screen.getByRole('dialog', { name: title })).getByLabelText(label)).toHaveValue('红队夺冠');
  } finally {
    await act(() => i18n.changeLanguage('zh').then(() => undefined));
  }
});
