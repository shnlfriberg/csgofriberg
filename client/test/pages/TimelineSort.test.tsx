import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import '../../src/i18n';
import { renderAtRoute } from '../render';
import TimelineSort from '../../src/pages/TimelineSort';
import TimelineLeaderboard from '../../src/timeline-sort/Leaderboard';
import TimelineStats from '../../src/timeline-sort/Stats';
import { Board } from '../../src/timeline-sort/Board';
import { FriendBoard } from '../../src/timeline-sort/FriendBoard';
import { SeriesScore } from '../../src/timeline-sort/SeriesScore';
import type { Game } from '../../src/timeline-sort/types';

const { get, post, roomAction, socket } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  roomAction: vi.fn(),
  socket: { on: vi.fn(), off: vi.fn(), connected: false },
}));
vi.mock('../../src/api/client', () => ({ api: { get, post }, errMsg: String }));
vi.mock('../../src/api/roomKernel', () => ({ roomAction, occupiedOf: vi.fn(), occupiedPath: vi.fn() }));
vi.mock('../../src/api/socket', () => ({ getSocket: () => socket }));
vi.mock('../../src/api/session', () => ({ hasAuthHint: () => false, ensureGuestSession: () => Promise.resolve() }));

const cards = Array.from({ length: 5 }, (_, i) => ({
  key: 'card-' + i,
  cn: '事件' + i,
  en: 'Event ' + i,
  category: 'transfer',
}));
const game: Game = {
  gameId: 'timeline-board',
  mode: 'normal',
  scene: 'practice',
  day: null,
  rule: 1,
  release: 'v1',
  gap: 6,
  cards,
  result: null,
  status: 'playing',
};

const hardCards = [
  ...cards,
  { ...cards[0], key: 'card-5', cn: '事件5' },
  { ...cards[1], key: 'card-6', cn: '事件6' },
].map((c) => ({ ...c, kind: 'report' }));
const hardOrder = hardCards.map((c) => c.key);
const legacyHard: Game = {
  ...game,
  gameId: 'old-hard',
  cards: hardCards,
  mode: 'hard',
  gap: 1,
  status: 'finished',
  result: { score: 7, pairs: 21, totalPairs: 21, order: hardOrder, correct: hardOrder, mistake: null },
};

beforeEach(() => {
  get.mockReset().mockResolvedValue({ data: { total: 8 } });
  post.mockReset();
  roomAction.mockReset();
});

describe('timeline sorting board', () => {
  it('saves the latest move after an in-flight draft and restores the accepted order after a conflict', async () => {
    socket.connected = true;
    try {
      const initial = cards.map(c => c.key);
      const props = { game: { ...game, scene: 'friend' as const, draft: { revision: 0, order: initial } },
        roomId: 'room-a', round: 'round-a', deadline: performance.now() + 180000,
        identity: 'draft-test', busy: false, onSubmit: vi.fn(), recover: vi.fn() };
      let ack!: (value: unknown) => void;
      roomAction.mockImplementationOnce(() => new Promise(resolve => { ack = resolve; }));
      const first = [initial[1], initial[0], ...initial.slice(2)];
      const second = [initial[1], initial[2], initial[0], ...initial.slice(3)];
      roomAction.mockResolvedValueOnce({ revision: 2, order: second });
      const view = render(<FriendBoard {...props} />);
      fireEvent.click(screen.getByRole('button', { name: '下移 事件0' }));
      fireEvent.click(screen.getByRole('button', { name: '下移 事件0' }));
      expect(roomAction).toHaveBeenCalledTimes(1);
      await act(async () => ack({ revision: 1, order: first }));
      await waitFor(() => expect(roomAction).toHaveBeenLastCalledWith('timeline:draft',
        { id: 'room-a', round: 'round-a', gameId: game.gameId, revision: 1, order: second }));
      const remote = [...initial].reverse();
      roomAction.mockResolvedValueOnce({ revision: 3, order: remote });
      fireEvent.click(screen.getByRole('button', { name: '下移 事件0' }));
      await waitFor(() => expect(screen.getAllByRole('listitem').map(el => el.dataset.key)).toEqual(remote));
      expect(props.onSubmit).not.toHaveBeenCalled();
      view.unmount();
    } finally {
      socket.connected = false;
    }
  });
  it('keeps a keyboard reorder on refresh, scopes drafts to the owner and retries with the same request ID', () => {
    const submit = vi.fn(async () => {});
    const view = render(<Board game={game} identity="a" busy={false} onSubmit={submit} />);
    const order = () => screen.getAllByRole('listitem').map((el) => el.dataset.key);
    fireEvent.keyDown(within(screen.getAllByRole('listitem')[1]).getAllByRole('button')[0], {
      key: 'ArrowUp',
      altKey: true,
    });
    expect(order().slice(0, 2)).toEqual(['card-1', 'card-0']);
    fireEvent.click(screen.getByRole('button', { name: '锁定答案' }));
    fireEvent.click(screen.getByRole('button', { name: '锁定答案' }));
    expect(submit.mock.calls[0]).toEqual(submit.mock.calls[1]);
    view.unmount();
    const restored = render(<Board game={game} identity="a" busy={false} onSubmit={submit} />);
    expect(order()[0]).toBe('card-1');
    restored.unmount();
    render(<Board game={game} identity="b" busy={false} onSubmit={submit} />);
    expect(order()[0]).toBe('card-0');
  });
  it('shows a sealed player their own submission without revealing dates, sources or correct positions', () => {
    const submittedOrder = cards.map((c) => c.key).reverse();
    render(<Board game={{ ...game, status: 'sealed', submittedOrder }} identity="c" busy={false} />);
    expect(screen.getAllByRole('listitem')[0].dataset.key).toBe(submittedOrder[0]);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button', { name: '正确时间线' })).toBeNull();
    expect(screen.getByText('已交卷，等待统一揭晓')).toBeInTheDocument();
  });

  it('shows card importance only after the answer is revealed', () => {
    const order = cards.map((card) => card.key);
    const active: Game = {
      ...game,
      mode: 'historian',
      rule: 2,
      gap: 1,
      cards: cards.map((card) => ({ ...card, kind: 'report', importance: 'routine' })),
    };
    const view = render(<Board game={active} identity="reveal" busy={false} />);
    expect(screen.queryByText('转会 · 日常')).not.toBeInTheDocument();
    view.rerender(<Board game={{
      ...active,
      status: 'finished',
      result: { score: 5, pairs: 10, totalPairs: 10, order, correct: order, mistake: null },
    }} identity="reveal" busy={false} />);
    expect(screen.getAllByText('转会 · 日常')).toHaveLength(5);
  });
});

describe('timeline difficulty entry points', () => {
  it.each([
    ['practice', 'easy', '/game/start', { variant: 'timeline-sort' }],
    ['daily', 'historian', '/timeline-sort/daily/start', {}],
  ] as const)('starts the selected mode in %s', async (scene, mode, url, options) => {
    post.mockResolvedValue({ data: { ...game, mode, scene, rule: 2, gap: mode === 'easy' ? 6 : 1 } });
    renderAtRoute(<TimelineSort />, { route: '/?scene=' + scene });
    const select = screen.getByRole('combobox', { name: '难度' });
    expect(within(select).getAllByRole('option').map((option) => option.textContent))
      .toEqual(['简单', '普通', '困难', '史官']);
    fireEvent.change(select, { target: { value: mode } });
    fireEvent.click(screen.getByRole('button', { name: '开始或继续' }));
    expect(await screen.findByText(/本局间隔下限/)).toHaveTextContent('5 张');
    expect(post).toHaveBeenCalledWith(url, { mode, hand: 5, ...options });
  });

  it.each(['practice', 'daily'] as const)('opens and restores separate five-card and seven-card %s games at the same difficulty', async (scene) => {
    const five: Game = { ...game, gameId: 'normal-five', hand: 5, scene, rule: 2 };
    const seven: Game = { ...five, gameId: 'normal-seven', hand: 7, cards: hardCards };
    const prefix = scene === 'practice' ? '/game' : '/timeline-sort/daily';
    post.mockImplementation(async (_url, { hand }) => ({ data: hand === 7 ? seven : five }));
    get.mockImplementation(async (url) => {
      if (url === prefix + '/normal-five/state') return { data: five };
      if (url === prefix + '/normal-seven/state') return { data: seven };
      return { data: { total: 8 } };
    });
    const route = '/?scene=' + scene;
    const view = renderAtRoute(<TimelineSort />, { route });
    const selector = () => screen.getByRole('combobox', { name: '题数' });
    const play = () => fireEvent.click(screen.getByRole('button', { name: '开始或继续' }));
    expect(selector()).toHaveValue('5');
    play();
    expect(await screen.findByText(/本局间隔下限 6 月 · 5 张/)).toBeInTheDocument();
    fireEvent.change(selector(), { target: { value: '7' } });
    play();
    expect(await screen.findByText(/本局间隔下限 6 月 · 7 张/)).toBeInTheDocument();
    expect(post.mock.calls.map(([url, body]) => [url, body.mode, body.hand])).toEqual([
      [prefix + '/start', 'normal', 5],
      [prefix + '/start', 'normal', 7],
    ]);
    view.unmount();

    renderAtRoute(<TimelineSort />, { route });
    expect(selector()).toHaveValue('7');
    expect(await screen.findByText(/本局间隔下限 6 月 · 7 张/)).toBeInTheDocument();
    fireEvent.change(selector(), { target: { value: '5' } });
    expect(await screen.findByText(/本局间隔下限 6 月 · 5 张/)).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('recovers the old hard seven-card storage key only in seven-card mode', async () => {
    sessionStorage.setItem('timeline:active:guest:hard:practice', legacyHard.gameId);
    get.mockImplementation(async (url) =>
      url === '/game/' + legacyHard.gameId + '/state' ? { data: legacyHard } : { data: { total: 8 } },
    );
    renderAtRoute(<TimelineSort />);
    fireEvent.change(screen.getByRole('combobox', { name: '难度' }), { target: { value: 'hard' } });
    expect(screen.getByRole('button', { name: '开始或继续' })).toBeEnabled();
    expect(get).not.toHaveBeenCalledWith('/game/' + legacyHard.gameId + '/state');
    fireEvent.change(screen.getByRole('combobox', { name: '题数' }), { target: { value: '7' } });
    expect(await screen.findByText('困难（旧规则） · 本局间隔下限 1 月 · 7 张')).toBeInTheDocument();
    expect(sessionStorage.getItem('timeline:active:guest:hard:practice:7')).toBe(legacyHard.gameId);
    expect(post).not.toHaveBeenCalled();
  });

  it('creates a historian friend room and displays its locked difficulty', async () => {
    const room = {
      id: 'friend-id',
      code: 'ABCDE12345',
      mode: 'historian',
      hand: 7,
      phase: 'waiting',
      series: { bestOf: 5, number: 0, wins: [0, 0], status: 'active', winner: null, roundResult: null },
      revision: 1,
      players: [],
    };
    roomAction.mockResolvedValue(room);
    renderAtRoute(<TimelineSort />, { route: '/?scene=friend' });
    fireEvent.change(screen.getByRole('combobox', { name: '对战赛制' }), { target: { value: '5' } });
    fireEvent.change(screen.getByRole('combobox', { name: '题数' }), { target: { value: '7' } });
    fireEvent.change(screen.getByRole('combobox', { name: '难度' }), { target: { value: 'historian' } });
    fireEvent.click(screen.getByRole('button', { name: '创建房间' }));
    expect(await screen.findByText('史官 · 等待开局')).toBeInTheDocument();
    expect(roomAction).toHaveBeenCalledWith('timeline:create', { id: expect.any(String), mode: 'historian', hand: 7, bestOf: 5 });
    expect(screen.getByRole('combobox', { name: '对战赛制' })).toBeDisabled();
    expect(screen.getByRole('combobox', { name: '难度' })).toBeDisabled();
    expect(screen.getByRole('combobox', { name: '题数' })).toBeDisabled();
    expect(screen.getByRole('combobox', { name: '题数' })).toHaveValue('7');
  });

  it('shows a tied round exactly as 本轮平局 and the winning series score after overtime', () => {
    const info = { bestOf: 1 as const, number: 1, wins: [0, 0] as [number, number], status: 'active' as const,
      winner: null, roundResult: { outcome: 'tie' as const, winner: null } };
    const { rerender } = render(<SeriesScore series={info} names={['A', 'B']} side={0} />);
    expect(screen.getByText('本轮平局')).toBeInTheDocument();
    expect(screen.getByText('你 0 – 0 B')).toBeInTheDocument();
    rerender(<SeriesScore names={['A', 'B']} side={0} series={{ ...info, wins: [1, 0], status: 'won',
      number: 2, winner: 0, roundResult: { outcome: 'win', winner: 0 } }} />);
    expect(screen.getByText('你赢得整场对战')).toBeInTheDocument();
    expect(screen.getByText('你 1 – 0 B')).toBeInTheDocument();
  });
  it('filters the daily leaderboard by the new difficulties and keeps old scores on their original scale', async () => {
    get.mockImplementation(async (_url, { params }) => ({
      data: params.mode === 'hard' && params.hand === 7
        ? [{ rank: 1, name: 'Old player', score: 6, size: 7, rule: 1 }]
        : [],
    }));
    render(<TimelineLeaderboard />);
    const select = screen.getByRole('combobox', { name: '难度' });
    for (const mode of ['easy', 'historian', 'hard']) {
      fireEvent.change(select, { target: { value: mode } });
      await waitFor(() => expect(get).toHaveBeenLastCalledWith('/timeline-sort/daily/board', {
        params: { mode, day: expect.any(String), hand: 5 },
      }));
    }
    expect(screen.queryByText('Old player · 6/7')).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox', { name: '题数' }), { target: { value: '7' } });
    expect(await screen.findByText('Old player · 6/7')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /旧规则/ })).toBeInTheDocument();
  });

  it('preserves seven-card legacy results and filters career history by the new modes', async () => {
    get.mockImplementation(async (url, { params }) => {
      if (url === '/stats/me') return { data: { completed: 1, perfect: 1, abandoned: 0, hitRate: 1, perfectRate: 1, pairRate: 1 } };
      if (url === '/stats/replays') return { data: { items: params.mode ? [] : [
        { id: legacyHard.gameId, mode: 'hard', rule: 1, scene: 'practice', score: 7, size: 7, status: 'finished', finished_at: Date.now() },
      ] } };
      return { data: legacyHard };
    });
    renderAtRoute(<TimelineStats />);
    expect(await screen.findByText('单人练习 · 困难（旧规则） · 7 张')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '查看复盘' }));
    expect(await screen.findByText('先后关系 · 21 / 21')).toBeInTheDocument();
    expect(screen.getByText('7 / 7')).toBeInTheDocument();
    expect(screen.getByText('困难（旧规则） · 本局间隔下限 1 月 · 7 张')).toBeInTheDocument();

    const select = screen.getByRole('combobox', { name: '难度' });
    expect(within(select).getAllByRole('option').map((option) => option.textContent))
      .toEqual(['全部', '简单', '普通', '困难', '史官']);
    fireEvent.change(select, { target: { value: 'historian' } });
    fireEvent.change(screen.getByRole('combobox', { name: '题数' }), { target: { value: '7' } });
    await waitFor(() => expect(get).toHaveBeenCalledWith('/stats/replays', {
      params: { variant: 'timeline-sort', mode: 'historian', scene: undefined, hand: 7, page: 1 },
    }));
  });
});
