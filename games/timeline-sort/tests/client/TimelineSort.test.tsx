import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import '../../../../client/src/i18n';
import { renderAtRoute } from '../../../../client/test/render';
import TimelineSort from '../../client/pages/TimelineSort';
import TimelineLeaderboard from '../../client/Leaderboard';
import TimelineStats from '../../client/Stats';
import { Board } from '../../client/Board';
import { FriendBoard } from '../../client/FriendBoard';
import { DailyBoard } from '../../client/DailyBoard';
import { SeriesScore } from '../../client/SeriesScore';
import PlayerEvents from '../../client/PlayerEvents';
import type { Game } from '../../client/types';

const { get, post, roomAction, socket } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  roomAction: vi.fn(),
  socket: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), connected: false },
}));
vi.mock('../../../../client/src/api/client', () => ({ api: { get, post }, errMsg: String }));
vi.mock('../../../../client/src/api/roomKernel', () => ({ roomAction, occupiedOf: vi.fn(), occupiedPath: vi.fn(), leaveOccupied: vi.fn() }));
vi.mock('../../../../client/src/api/socket', () => ({ getSocket: () => socket }));
vi.mock('../../../../client/src/api/session', () => ({ hasAuthHint: () => false, ensureGuestSession: () => Promise.resolve() }));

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

const modeNames = { easy: '简单', normal: '普通', hard: '困难', historian: '史官' } as const;
function choice(group: string, name: string) {
  return within(screen.getByRole('group', { name: group })).getByRole('button', { name });
}

beforeEach(() => {
  get.mockReset().mockResolvedValue({ data: { total: 8 } });
  post.mockReset();
  roomAction.mockReset();
});

describe('timeline sorting board', () => {
  it('loads career events only on first expansion and cancels on unmount', async () => {
    get.mockReturnValue(new Promise(() => {}));
    const page = render(<PlayerEvents id={42} />);
    expect(get).not.toHaveBeenCalled();
    const summary = page.container.querySelector('summary')!;
    fireEvent.click(summary);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    const signal = get.mock.calls[0][1].signal;
    expect(signal.aborted).toBe(false);
    page.unmount();
    expect(signal.aborted).toBe(true);
  });

  it('previews a whole-row drag and writes a friend draft only on a valid drop', ({ onTestFinished }) => {
    const order = cards.map(c => c.key);
    const change = vi.fn();
    render(<Board game={game} identity="pointer" busy={false} onSubmit={vi.fn()} draft={{ order, change }} />);
    const rows = screen.getAllByRole('listitem');
    const hit = vi.fn<Document['elementFromPoint']>().mockReturnValue(rows[2]);
    Object.defineProperty(document, 'elementFromPoint', { value: hit, configurable: true });
    onTestFinished(() => { Reflect.deleteProperty(document, 'elementFromPoint'); });
    const pointer = { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0 };
    const drag = () => {
      fireEvent.pointerDown(within(rows[0]).getByText('事件0'), { ...pointer, clientY: 10 });
      fireEvent.pointerMove(window, { ...pointer, clientY: 90 });
    };
    drag();
    expect(rows[2]).toHaveClass('ts-target');
    expect(document.querySelector('.ts-preview')).toHaveAttribute('aria-hidden', 'true');
    expect(change).not.toHaveBeenCalled();
    fireEvent.pointerCancel(window, { pointerId: 1 });
    expect(document.querySelector('.ts-preview')).toBeNull();
    drag();
    hit.mockReturnValue(null);
    fireEvent.pointerUp(window, { pointerId: 1, clientY: 90 });
    expect(change).not.toHaveBeenCalled();
    hit.mockReturnValue(rows[2]);
    drag();
    fireEvent.pointerUp(window, { pointerId: 1, clientY: 90 });
    expect(change).toHaveBeenCalledExactlyOnceWith([order[1], order[2], order[0], ...order.slice(3)]);
  });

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
    expect(document.querySelector('.ts-correct, .ts-incorrect')).toBeNull();
  });

  it('marks submitted positions, shows corrections, and restores the marks after reviewing the answer', () => {
    const correct = cards.map(c => c.key);
    const order = [correct[1], correct[0], ...correct.slice(2)];
    const result = { order, correct, score: 3, pairs: 9, totalPairs: 10, mistake: null };
    render(<Board game={{ ...game, status: 'finished', result }} identity="review" busy={false} />);
    const rows = () => screen.getAllByRole('listitem');
    expect(rows()[0]).toHaveClass('ts-incorrect');
    expect(within(rows()[0]).getByText('正确位置 2')).toBeVisible();
    expect(rows()[1]).toHaveClass('ts-incorrect');
    expect(rows()[2]).toHaveClass('ts-correct');
    fireEvent.click(screen.getByRole('button', { name: '正确时间线' }));
    expect(rows().map(row => row.dataset.key)).toEqual(correct);
    expect(rows().every(row => row.classList.contains('ts-correct'))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '我的顺序' }));
    expect(rows().map(row => row.dataset.key)).toEqual(order);
    expect(document.querySelectorAll('.ts-incorrect')).toHaveLength(2);
  });

  it('pages through the complete embedded daily ranking and preserves tied ranks', async () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({name: 'Player ' + (i + 1), rank: i < 4 ? 1 : 5, score: i < 4 ? 5 : 4, size: 5}));
    get.mockResolvedValue({ data: rows });
    render(<DailyBoard day="2026-12-03" mode="normal" hand={5} pageSize={5} />);
    expect(await screen.findByText('Player 1 · 5/5')).toBeVisible();
    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', {name: '下一页'}));
    expect(screen.getByText('Player 7 · 4/5')).toHaveAttribute('value', '5');
    expect(screen.getByRole('button', {name: '下一页'})).toBeDisabled();
    fireEvent.click(screen.getByRole('button', {name: '上一页'}));
    expect(screen.getByText('Player 1 · 5/5')).toBeVisible();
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
  it('confirms practice restart and exit, and keeps the current board if exit fails', async () => {
    const next = { ...game, gameId: 'new-hand' };
    post.mockResolvedValueOnce({ data: game })
      .mockResolvedValueOnce({ data: next }).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({});
    renderAtRoute(<TimelineSort />, { route: '/?scene=practice' });
    const button = (name: string) => screen.getByRole('button', { name });
    async function decide(action: string, choice: string) {
      fireEvent.click(button(action));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: choice }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    }
    fireEvent.click(button('开始或继续'));
    await screen.findByRole('button', { name: '重新开始游戏' });
    await decide('重新开始游戏', '取消');
    expect(post).toHaveBeenCalledTimes(1);
    await decide('重新开始游戏', '重新开始游戏');
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1]).toEqual(['/game/timeline-board/command', { action: 'restart' }]);
    await decide('退出游戏', '退出游戏');
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    await decide('退出游戏', '退出游戏');
    expect(await screen.findByRole('button', { name: '开始或继续' })).toBeEnabled();
    expect(post).toHaveBeenLastCalledWith('/game/new-hand/exit', {});
  });

  it('keeps a daily draft on exit and resets only the order when restarting', async () => {
    const daily = { ...game, scene: 'daily', day: new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10) };
    post.mockResolvedValue({ data: daily });
    renderAtRoute(<TimelineSort />, { route: '/?scene=daily' });
    const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
    await click('开始或继续');
    await click('下移 事件0');
    await click('退出游戏');
    await click('开始或继续');
    expect(screen.getAllByRole('listitem')[0].dataset.key).toBe('card-1');
    await click('重新开始游戏');
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '重新开始游戏' }));
    await waitFor(() => expect(screen.getAllByRole('listitem')[0].dataset.key).toBe('card-0'));
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('stops counting when leaving the daily board even though the same game is available to resume', async () => {
    const daily = { ...game, scene: 'daily', day: new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10) };
    post.mockResolvedValue({ data: daily });
    socket.emit.mockReset();
    socket.connected = true;
    try {
      renderAtRoute(<TimelineSort />, { route: '/?scene=daily' });
      const signal = { gameId: daily.gameId, mode: 'timelineDaily' };
      expect(socket.emit).not.toHaveBeenCalled();
      for (let i = 0; i < 2; i++) {
        fireEvent.click(await screen.findByRole('button', { name: '开始或继续' }));
        await waitFor(() => expect(socket.emit).toHaveBeenLastCalledWith('presence:daily', signal));
        fireEvent.click(await screen.findByRole('button', { name: '退出游戏' }));
        await waitFor(() => expect(socket.emit).toHaveBeenLastCalledWith('presence:daily', null));
      }
      expect(post).toHaveBeenCalledTimes(1);
    } finally { socket.connected = false; }
  });

  it.each([
    ['practice', 'easy', '/game/start', { variant: 'timeline-sort' }],
    ['daily', 'historian', '/timeline-sort/daily/start', {}],
  ] as const)('starts the selected mode in %s', async (scene, mode, url, options) => {
    post.mockResolvedValue({ data: { ...game, mode, scene, rule: 2, gap: mode === 'easy' ? 6 : 1 } });
    renderAtRoute(<TimelineSort />, { route: '/?scene=' + scene });
    const select = screen.getByRole('group', { name: '难度' });
    expect(within(select).getAllByRole('button').map((option) => option.textContent))
      .toEqual(['简单', '普通', '困难', '史官']);
    fireEvent.click(choice('难度', modeNames[mode]));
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
    const handChoice = (n: number) => choice('题数', n + ' 张');
    const play = () => fireEvent.click(screen.getByRole('button', { name: '开始或继续' }));
    expect(handChoice(5)).toHaveAttribute('aria-pressed', 'true');
    play();
    expect(await screen.findByText(/本局间隔下限 6 月 · 5 张/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: '返回大厅' }));
    fireEvent.click(handChoice(7));
    play();
    expect(await screen.findByText(/本局间隔下限 6 月 · 7 张/)).toBeInTheDocument();
    expect(post.mock.calls.map(([url, body]) => [url, body.mode, body.hand])).toEqual([
      [prefix + '/start', 'normal', 5],
      [prefix + '/start', 'normal', 7],
    ]);
    view.unmount();

    renderAtRoute(<TimelineSort />, { route: route + '&play=1' });
    expect(await screen.findByText(/本局间隔下限 6 月 · 7 张/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: '返回大厅' }));
    expect(handChoice(7)).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(handChoice(5));
    await waitFor(() => expect(screen.getByRole('button', { name: '开始或继续' })).toBeEnabled());
    play();
    expect(await screen.findByText(/本局间隔下限 6 月 · 5 张/)).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(scene === 'practice' ? 3 : 2);
  });

  it('recovers the old hard seven-card storage key only in seven-card mode', async () => {
    sessionStorage.setItem('timeline:active:guest:hard:practice', legacyHard.gameId);
    get.mockImplementation(async (url) =>
      url === '/game/' + legacyHard.gameId + '/state' ? { data: legacyHard } : { data: { total: 8 } },
    );
    renderAtRoute(<TimelineSort />);
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /每日同题/ })).toHaveAttribute('href', '/?scene=daily');
    expect(screen.getByRole('link', { name: /好友对战/ })).toHaveAttribute('href', '/?scene=friend');
    fireEvent.click(screen.getByRole('link', { name: /单人游戏/ }));
    fireEvent.click(choice('难度', '困难'));
    expect(screen.getByRole('button', { name: '开始或继续' })).toBeEnabled();
    expect(get).not.toHaveBeenCalledWith('/game/' + legacyHard.gameId + '/state');
    fireEvent.click(choice('题数', '7 张'));
    await waitFor(() => expect(screen.getByRole('button', { name: '开始或继续' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '开始或继续' }));
    expect(await screen.findByText('困难（旧规则） · 本局间隔下限 1 月 · 7 张')).toBeInTheDocument();
    expect(sessionStorage.getItem('timeline:active:guest:hard:practice:7')).toBe(legacyHard.gameId);
    expect(post).not.toHaveBeenCalled();
  });

  it('opens the catalog in a modal, retries a failed request and restores focus', async () => {
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
    get.mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce({ data: { total: 8, easy: 2, normal: 4, hard: 6, historian: 8 } });
    renderAtRoute(<TimelineSort />);
    const trigger = screen.getByRole('button', { name: '题库概览' });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: '题库概览' });
    fireEvent.click(await within(dialog).findByRole('button', { name: '重新读取' }));
    expect(await within(dialog).findByText(/史官 8/)).toBeInTheDocument();
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('rejects a pasted ten-character invite without joining its five-character prefix', () => {
    renderAtRoute(<TimelineSort />, { route: '/?scene=friend' });
    const input = screen.getByRole('textbox', { name: '房间码' });
    expect(input).toHaveAttribute('maxLength', '5');
    const paste = (text: string) => fireEvent.paste(input, { clipboardData: { getData: () => text } });
    paste('abcde12345');
    expect(input).toHaveValue('');
    expect(screen.getByRole('button', { name: '加入' })).toBeDisabled();
    paste(' dun44 ');
    expect(input).toHaveValue('DUN44');
    expect(screen.getByRole('button', { name: '加入' })).toBeEnabled();
    expect(roomAction).not.toHaveBeenCalled();
  });

  it('creates a historian friend room and displays its locked difficulty', async ({ onTestFinished }) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    onTestFinished(() => { if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor); else Reflect.deleteProperty(navigator, 'clipboard'); });
    const room = {
      id: 'friend-id',
      code: 'DUN44', host: true,
      mode: 'historian',
      hand: 7,
      phase: 'waiting',
      series: { bestOf: 5, number: 0, wins: [0, 0], status: 'active', winner: null, roundResult: null },
      revision: 1,
      players: [],
    };
    roomAction.mockResolvedValue(room);
    renderAtRoute(<TimelineSort />, { route: '/?scene=friend' });
    fireEvent.click(choice('对战赛制', 'BO5'));
    fireEvent.click(choice('题数', '7 张'));
    fireEvent.click(choice('难度', '史官'));
    fireEvent.click(screen.getByRole('button', { name: '创建房间' }));
    expect(await screen.findByText('史官 · 7 张 · BO5')).toBeInTheDocument();
    expect(screen.getByText('DUN44')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '复制房间码' }));
    expect(await screen.findByRole('button', { name: '已复制' })).toBeEnabled();
    expect(writeText).toHaveBeenCalledWith('DUN44');
    expect(roomAction).toHaveBeenCalledWith('timeline:create', { id: expect.any(String), mode: 'historian', hand: 7, bestOf: 5 });
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    roomAction.mockResolvedValue(null);
    fireEvent.click(screen.getByRole('button', { name: '退出游戏' }));
    await screen.findByRole('group', { name: '题数' });
    expect(choice('题数', '7 张')).toHaveAttribute('aria-pressed', 'true');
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
    for (const mode of ['easy', 'historian', 'hard'] as const) {
      fireEvent.click(choice('难度', modeNames[mode]));
      await waitFor(() => expect(get).toHaveBeenLastCalledWith('/timeline-sort/daily/board', {
        params: { mode, day: expect.any(String), hand: 5 },
      }));
    }
    expect(screen.queryByText('Old player · 6/7')).not.toBeInTheDocument();
    fireEvent.click(choice('题数', '7 张'));
    expect(await screen.findByText('Old player · 6/7')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /旧规则/ })).toBeInTheDocument();
  });

  it('opens the new daily puzzle from setup after Beijing midnight and still offers an unfinished previous day', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-03T15:59:59Z'));
    try {
      const daily = { ...game, scene: 'daily', day: '2026-12-03' };
      post.mockResolvedValueOnce({ data: daily }).mockResolvedValueOnce({ data: { ...daily, day: '2026-12-04', gameId: 'today' } });
      renderAtRoute(<TimelineSort />, { route: '/?scene=daily' });
      fireEvent.click(screen.getByRole('button', { name: '开始或继续' }));
      await screen.findByText('2026-12-03');
      now.mockReturnValue(Date.parse('2026-12-03T16:00:01Z'));
      fireEvent.focus(window);
      expect(await screen.findByRole('button', { name: '进入今日题' })).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: '退出游戏' }));
      expect(await screen.findByRole('button', { name: '继续 2026-12-03 的题目' })).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: '进入今日题' }));
      expect(await screen.findByText('2026-12-04')).toBeInTheDocument();
    } finally { now.mockRestore(); }
  });
  it('preserves seven-card legacy results and filters career history by the new modes', async () => {
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
    get.mockImplementation(async (url, { params }) => {
      if (url === '/stats/me') {
        const summary = { completed: 1, perfect: 1, modes: { practice: 1 }, abandoned: 0, hitRate: 1, perfectRate: 1, pairRate: 1 };
        return { data: { ...summary, global: { ...summary, completed: 42, hitRate: 0.312 } } };
      }
      if (url === '/stats/replays') return { data: { items: params.mode ? [] : [
        { id: legacyHard.gameId, mode: 'hard', rule: 1, scene: 'practice', score: 7, size: 7, status: 'finished', finished_at: Date.now() },
      ] } };
      if (get.mock.calls.filter(([path]) => path === url).length === 1) throw Error('offline');
      return { data: legacyHard };
    });
    renderAtRoute(<TimelineStats />);
    const site = within(await screen.findByRole('table', { name: '全站统计' }));
    expect(site.getByText('42')).toBeInTheDocument();
    expect(site.getByText('31.2%')).toBeInTheDocument();
    expect(screen.getByRole('table', { name: '个人统计' })).not.toHaveTextContent('31.2%');
    const history = within(await screen.findByRole('table', { name: '' }));
    expect(history.getByText('单人游戏 · 困难（旧规则） · 7 张')).toBeInTheDocument();
    fireEvent.click(history.getByRole('button', { name: '查看复盘' }));
    fireEvent.click(await screen.findByRole('button', { name: '重新读取' }));
    expect(get.mock.calls.filter(([url]) => url === '/stats/replays')).toHaveLength(1);
    expect(await screen.findByText('先后关系 · 21 / 21')).toBeInTheDocument();
    expect(screen.getByText('7 / 7')).toBeInTheDocument();
    expect(screen.getByText('困难（旧规则） · 本局间隔下限 1 月 · 7 张')).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /关闭/ }));

    const select = screen.getByRole('combobox', { name: '难度' });
    expect(within(select).getAllByRole('option').map((option) => option.textContent))
      .toEqual(['全部', '简单', '普通', '困难', '史官']);
    fireEvent.change(select, { target: { value: 'historian' } });
    fireEvent.change(screen.getByRole('combobox', { name: '题数' }), { target: { value: '7' } });
    await waitFor(() => expect(get).toHaveBeenCalledWith('/stats/me', {
      params: { variant: 'timeline-sort', mode: 'historian', scene: undefined, hand: 7 },
    }));
    await waitFor(() => expect(get).toHaveBeenCalledWith('/stats/replays', {
      params: { variant: 'timeline-sort', mode: 'historian', scene: undefined, hand: 7, page: 1 },
    }));
  });
});
