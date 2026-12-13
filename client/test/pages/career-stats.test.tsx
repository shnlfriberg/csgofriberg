import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderAtRoute } from '../render';
import Stats from '../../src/pages/Stats';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../src/api/client', () => ({ api: { get }, errMsg: String }));
vi.mock('../../src/api/session', () => ({ hasAuthHint: () => false, ensureGuestSession: async () => undefined }));
vi.mock('../../../games/cs-chain/client/Board', () => ({ default: ({ game }: { game: { gameId: string } }) => <p>{game.gameId}</p> }));

const grid = {
  personal: { played: 4, average: 5.5, best: 9, perfect: 1 },
  totals: [{ mode: 'daily', played: 4 }], days: 4, best: 1, streak: 1,
  global: { played: 53, average: 7.83, best: 9, perfect: 11, totals: [{ mode: 'daily', played: 15 }] },
};
const solo = { games: 0, played: 0, average: 0, best: 0, full: 0, win: 0, loss: 0, draw: 0, winRate: 0 };
const chain = {
  solo, match: solo, friend: { ...solo, games: 1, played: 1, win: 1, winRate: 1, average: 10 },
  global: { solo, match: solo, friend: { ...solo, games: 8, played: 16, win: 6, loss: 6, draw: 4, winRate: .375, average: 5.5 } },
};
const timestamp = 1797081600000;
const renderStats = (variant: string) => renderAtRoute(<Stats />, { path: '/stats', route: '/stats?variant=' + variant });
const select = (name: string, value: string) => fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } });

beforeEach(() => {
  get.mockReset().mockImplementation(async (url, { params } = {}) => {
    if (url.startsWith('/stats/games/')) return { data: { gameId: 'private-id' } };
    const isGrid = params.variant === 'grid';
    if (url === '/stats/me') return { data: isGrid ? grid : chain };
    if (isGrid) return { headers: { 'x-has-next': 'true' }, data: [
      { id: 'board-id', difficulty: 'beginner', mode: 'daily', score: 7, created_at: timestamp },
    ] };
    return { data: { hasNext: false, items: [
      { id: 'private-id', scene: 'friend', topic: 'major:2', score: 10, outcome: 'win', created_at: timestamp },
    ] } };
  });
});

describe('career comparisons', () => {
  it('keeps grid streaks personal, applies both filters and pages only the replay list', async () => {
    renderStats('grid&difficulty=beginner');
    const site = within(await screen.findByRole('table', { name: '全站统计' }, { timeout: 5000 }));
    expect(site.getByText('53')).toBeInTheDocument();
    expect(site.getByText('20.8%')).toBeInTheDocument();
    expect(site.queryByText('连续满分')).toBeNull();
    expect(within(screen.getByRole('table', { name: '个人统计' })).getByText('连续满分')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: '回看棋盘' })[0].getAttribute('href')).not.toContain('board-id');
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    await waitFor(() => expect(get).toHaveBeenCalledWith('/stats/replays', {
      params: { variant: 'grid', difficulty: 'beginner', page: 2, mode: undefined },
    }));
    expect(get.mock.calls.filter(([url]) => url === '/stats/me')).toHaveLength(1);
    select('模式', 'practice');
    select('难度', 'normal');
    const params = { variant: 'grid', difficulty: 'normal', mode: 'practice' };
    await waitFor(() => expect(get).toHaveBeenCalledWith('/stats/replays', { params: { ...params, page: 1 } }));
    expect(get).toHaveBeenCalledWith('/stats/me', { params });
    expect(screen.queryByText('连续满分')).toBeNull();
  });

  it('uses distinct duel counts, keeps private replay IDs out of URLs and returns to the filter', async () => {
    renderStats('cs-chain&scene=bad&page=-1');
    await screen.findByRole('table', { name: '全站统计' }, { timeout: 5000 });
    select('模式', 'friend');
    const site = within(await screen.findByRole('table', { name: '全站统计' }, { timeout: 5000 }));
    expect(site.getByText('8')).toBeInTheDocument();
    expect(site.getByText('6/6/4')).toBeInTheDocument();
    expect(site.getByText('37.5%')).toBeInTheDocument();
    expect(screen.getByRole('table', { name: '个人统计' })).toHaveTextContent('100.0%');
    expect(get).toHaveBeenCalledWith('/stats/me', { params: { variant: 'cs-chain', scene: 'friend' } });
    const link = screen.getAllByRole('link', { name: '回放' })[0];
    expect(link.getAttribute('href')).not.toContain('private-id');
    fireEvent.click(link);
    expect(await screen.findByText('private-id')).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith('/stats/games/private-id/replay?variant=cs-chain');
    fireEvent.click(screen.getByRole('link', { name: '返回' }));
    expect(await screen.findByRole('combobox', { name: '模式' })).toHaveValue('friend');
  });

  it('allows a retry on a personal-only response without dropping the replay list', async () => {
    get.mockResolvedValueOnce({ data: { personal: grid.personal, totals: grid.totals } });
    renderStats('grid');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: '回看棋盘' })[0]).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('table', { name: '全站统计' })).toHaveTextContent('53');
  });

  it('keeps results available when the replay list fails and supports retry', async () => {
    get.mockResolvedValueOnce({ data: chain }).mockRejectedValueOnce(new Error('offline'));
    renderStats('cs-chain&scene=solo');
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    expect(screen.getByRole('table', { name: '个人统计' })).toHaveTextContent('—');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findAllByRole('link', { name: '回放' });
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
