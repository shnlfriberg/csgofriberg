import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import GridPage from '../../client/GridPage';
import { clearPlayerListCache } from '../../../../client/src/api/playerList';
import { renderAtRoute } from '../../../../client/test/render';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../../../client/src/api/client', () => ({ api: { get, post }, errMsg: String }));
vi.mock('../../../../client/src/api/session', () => ({ hasAuthHint: () => false, ensureGuestSession: vi.fn() }));

const path = '/entertainment/grid';
const board = {
  gameId: 'first', variant: 'grid', mode: 'practice', difficulty: 'normal', score: 0, version: 12,
  day: null, expiresAt: null, guessCount: 12, finished: false, rosterVersion: 'frozen', cells: Array(9).fill(null),
  headers: Array.from({ length: 6 }, (_, i) => ({ kind: 'team', value: String(i) })),
};
beforeEach(() => { get.mockReset(); post.mockReset(); sessionStorage.clear(); clearPlayerListCache(); });

it('waits for an explicit start after scene and difficulty selection, and confirms restarts and exits', async () => {
  get.mockImplementation((url: string) => Promise.resolve({ data: url === '/players/list' ? { players: [] }
    : url.includes('/next/') ? { ...board, gameId: 'next', version: 0, guessCount: 0 } : board }));
  post.mockImplementation((url: string) => Promise.resolve({ data: { gameId: url.endsWith('command') ? 'next' : 'first' } }));
  renderAtRoute(<GridPage />, { path: path + '/:scene?', route: path });
  expect(screen.queryByRole('group', { name: '难度' })).toBeNull();
  fireEvent.click(screen.getByRole('link', { name: /无限游玩/ }));
  fireEvent.click(screen.getByRole('button', { name: '普通版' }));
  expect(post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '开始或继续' }));
  await screen.findByText('已猜测 12 次');
  await waitFor(() => expect(get).toHaveBeenCalledWith('/players/list', { params: { gridRoster: 'frozen' } }));
  expect(screen.getByRole('button', { name: '放弃并揭晓' })).toBeEnabled();
  expect(post).toHaveBeenCalledExactlyOnceWith('/game/start', { variant: 'grid', mode: 'practice', difficulty: 'normal' });
  expect(screen.queryByRole('group', { name: '难度' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重新开始' }));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '取消' }));
  expect(post).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.getByRole('button', { name: '重新开始' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: '重新开始' }));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '重新开始' }));
  await screen.findByText('已猜测 0 次');
  expect(post).toHaveBeenCalledWith('/game/first/command', { action: 'restart', version: 12 });
  fireEvent.click(screen.getByRole('button', { name: '退出游戏' }));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '退出游戏' }));
  await screen.findByRole('button', { name: '开始或继续' });
  expect(post).toHaveBeenCalledWith('/game/next/exit');
  expect(screen.getByRole('button', { name: '普通版' })).toHaveAttribute('aria-pressed', 'true');
});

it('returns an expired room to setup without starting another board on refresh', async () => {
  get.mockRejectedValue({ response: { data: { code: 'GAME_NOT_FOUND' } } });
  renderAtRoute(<GridPage />, { path: path + '/:scene?', route: path + '?scene=practice&difficulty=normal&play=old' });
  expect(await screen.findByRole('alert')).toHaveTextContent('这局已过期或已关闭');
  fireEvent.click(screen.getByRole('link', { name: '返回大厅' }));
  await screen.findByRole('button', { name: '开始或继续' });
  expect(post).not.toHaveBeenCalled();
});

it('opens an archived daily board from its shareable day and difficulty without a game ID', async () => {
  const day = '2026-12-10';
  get.mockImplementation(async (url: string) => {
    if (url === '/players/list') return { data: { players: [] } };
    if (url.startsWith('/grid/days?')) return { data: { days: [], today: '2026-12-11' } };
    if (url.startsWith('/grid/distribution/')) return { data: { scores: Array(10).fill(0), total: 0 } };
    if (url.startsWith('/stats/')) return { data: { days: 0, streak: 0, best: 0 } };
    return { data: { ...board, gameId: '', day, mode: 'daily', difficulty: 'beginner', finished: true } };
  });
  renderAtRoute(<GridPage />, { path: path + '/:scene?', route: path + '?day=' + day + '&difficulty=beginner' });
  await waitFor(() => expect(get).toHaveBeenCalledWith('/grid/archive/' + day + '?difficulty=beginner'));
  await waitFor(() => expect(get).toHaveBeenCalledWith('/players/list', { params: { gridRoster: 'frozen' } }));
  fireEvent.click(screen.getByRole('link', { name: '返回大厅' }));
  expect(await screen.findByRole('button', { name: '简单版' })).toHaveAttribute('aria-pressed', 'true');
  expect(post).not.toHaveBeenCalled();
});
