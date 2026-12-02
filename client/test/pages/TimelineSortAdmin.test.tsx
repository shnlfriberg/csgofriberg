import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import TimelineAdmin from '../../src/timeline-sort/Admin';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../src/api/client', () => ({ api, errMsg: () => '请求失败' }));
vi.mock('../../src/api/pow', () => ({ ensurePow: vi.fn() }));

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
  expect(screen.getByText('候选卡 标准（旧规则） 7 · 困难（旧规则） 10')).toBeInTheDocument();

  function selectFile() {
    const file = new File([], 'cards.json');
    Object.defineProperty(file, 'text', { value: async () => '[]' });
    fireEvent.change(screen.getByLabelText('选择题库文件（JSON 或 JSONL）'), { target: { files: [file] } });
  }

  selectFile();
  const preview = screen.getByRole('button', { name: '导入预检' });
  fireEvent.click(preview);
  expect(await screen.findByText('候选卡 简单 9 · 普通 9 · 困难 12 · 史官 20')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '发布此版本' })).toBeInTheDocument();
  expect(api.post).toHaveBeenLastCalledWith('/admin/timeline-sort/import', {
    manifest: { format: 1, cards: [] }, importMode: 'merge', publish: false, revision: 4,
  });

  selectFile();
  await waitFor(() => expect(preview).toBeEnabled());
  fireEvent.click(preview);
  expect(await screen.findByRole('alert')).toHaveTextContent('7 张玩法无法组成合规的题组：简单 / 史官。');
  expect(screen.queryByRole('button', { name: '发布此版本' })).not.toBeInTheDocument();
});
