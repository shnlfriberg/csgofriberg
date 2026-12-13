import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import TimelineAdmin from '../../client/admin/Admin';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../../../client/src/api/client', () => ({ api, errMsg: () => '请求失败' }));
vi.mock('../../../../client/src/api/pow', () => ({ ensurePow: vi.fn() }));

it('waits for the published revision before enabling another import', async () => {
  const counts = { total: 12, normal: 7, hard: 12 };
  const catalog = (revision: number) => ({ data: { current: { version: 'active', revision },
    releases: [{ version: 'active', summary: counts }], activeSummary: counts } });
  let finishRefresh!: (info: ReturnType<typeof catalog>) => void;
  api.get.mockResolvedValueOnce(catalog(8)).mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve; }));
  api.post.mockResolvedValue({ data: { ...counts, added: 0, changed: 1, removed: 0 } });
  render(<TimelineAdmin />);
  await screen.findByRole('button', { name: '导出题库' });
  fireEvent.change(screen.getByLabelText('选择题库文件（JSON 或 JSONL）'), { target: {
    files: [{ text: async () => '{"format":1,"cards":[]}' }],
  } });
  const preview = screen.getByRole('button', { name: '导入预检' });
  fireEvent.click(preview);
  fireEvent.click(await screen.findByRole('button', { name: '发布此版本' }));
  await screen.findByText('题库已发布。');
  expect(preview).toBeDisabled();
  await act(async () => finishRefresh(catalog(9)));
  fireEvent.click(preview);
  await waitFor(() => expect(api.post).toHaveBeenLastCalledWith('/admin/timeline-sort/import',
    expect.objectContaining({ publish: false, revision: 9 }), { timeout: 120_000 }));
});

it('requires a successful refresh after losing access to the current revision', async () => {
  const counts = { total: 12, normal: 7, hard: 12 };
  const data = { current: { version: 'active', revision: 8 }, releases: [{ version: 'active', summary: counts }] };
  api.get.mockResolvedValueOnce({ data }).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ data });
  render(<TimelineAdmin />);
  await screen.findByRole('button', { name: '导出题库' });
  fireEvent.change(screen.getByLabelText('选择题库文件（JSON 或 JSONL）'), { target: {
    files: [new File(['[]'], 'cards.json')],
  } });
  expect(screen.getByRole('button', { name: '导入预检' })).toBeEnabled();
  act(() => { window.dispatchEvent(new Event('timeline-catalog-changed')); });
  const alert = await screen.findByRole('alert');
  expect(screen.getByRole('button', { name: '导入预检' })).toBeDisabled();
  fireEvent.click(alert.querySelector('button')!);
  expect(await screen.findByRole('button', { name: '导出题库' })).toBeEnabled();
});

it('shows current and legacy pool counts and reports unavailable difficulties in import preflight', async () => {
  const old = { total: 10, normal: 7, hard: 10 };
  const current = {
    total: 20,
    easy: 9,
    normal: 9,
    hard: 12,
    historian: 19,
    rule: 2,
    availability: { easy: true, normal: true, hard: true, historian: true },
  };
  api.get.mockResolvedValue({
    data: {
      current: { version: 'active', revision: 4, entry_enabled: true, games_enabled: true },
      activeSummary: current,
      releases: [
        { version: 'active', summary: old, created_at: 0 },
        { version: 'legacy', summary: old, created_at: 0 },
      ],
    },
  });
  api.post
    .mockResolvedValueOnce({ data: { ...current, historian: 20, added: 1, changed: 0, removed: 0 } })
    .mockRejectedValueOnce({ response: {
      data: { unavailable: ['easy', 'historian'], unavailableByHand: { 5: [], 7: ['easy', 'historian'] } },
    } });

  render(<TimelineAdmin />);
  expect(await screen.findByText('候选卡 简单 9 · 普通 9 · 困难 12 · 史官 19')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '导出题库' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: '历史版本' }));
  fireEvent.click(screen.getByText(/10/, { selector: 'summary' }));
  expect(screen.getByText('候选卡 标准（旧规则） 7 · 困难（旧规则） 10')).toBeInTheDocument();

  function selectFile() {
    const file = new File([], 'cards.json');
    Object.defineProperty(file, 'text', { value: async () => '[]' });
    fireEvent.change(screen.getByLabelText('选择题库文件（JSON 或 JSONL）'), { target: { files: [file] } });
  }

  fireEvent.click(screen.getByRole('button', { name: '导入题卡' }));
  selectFile();
  const preview = screen.getByRole('button', { name: '导入预检' });
  fireEvent.click(preview);
  expect(await screen.findByText('候选卡 简单 9 · 普通 9 · 困难 12 · 史官 20')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '配图与设置' }));
  expect(screen.getByRole('checkbox', { name: '允许开新局' })).toBeChecked();
  expect(screen.queryByRole('button', { name: '发布此版本' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '导入题卡' }));
  expect(screen.getByRole('button', { name: '发布此版本' })).toBeEnabled();
  expect(api.post).toHaveBeenLastCalledWith('/admin/timeline-sort/import', {
    manifest: { format: 1, cards: [] }, importMode: 'merge', publish: false, revision: 4,
  }, { timeout: 120_000 });

  selectFile();
  await waitFor(() => expect(preview).toBeEnabled());
  fireEvent.click(preview);
  expect(await screen.findByRole('alert')).toHaveTextContent('7 张玩法无法组成合规的题组：简单 / 史官。');
  expect(screen.queryByRole('button', { name: '发布此版本' })).not.toBeInTheDocument();
});
