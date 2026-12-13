import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '../../../../client/src/i18n';
import Board, { countdown } from '../../client/Board';
import ChainPage from '../../client/Page';
import { renderAtRoute } from '../../../../client/test/render';
import type { Game } from '../../client/types';
const get = vi.hoisted(() => vi.fn(async () => ({ data: { players: [
  { id: 1, nickname: 's1mple' }, { id: 2, nickname: 'NiKo' },
] } })));
const post = vi.hoisted(() => vi.fn());
vi.mock('../../../../client/src/api/client', () => ({ api: { get, post }, errMsg: String }));
vi.mock('../../../../client/src/api/session', () => ({ hasAuthHint: () => false, ensureGuestSession: async () => undefined }));
vi.mock('../../../../client/src/api/socket', () => ({ getSocket: () => ({ on: vi.fn(), off: vi.fn() }) }));

function fixture(): Game {
  const now = Date.now();
  return {
    gameId: 'test',
    topic: 'major:3&role:awper',
    scene: 'friend',
    turn: 0,
    active: 0,
    me: 0,
    deadline: now + 60000,
    serverTime: now,
    finished: false,
    end: null,
    maxLives: 5,
    feedback: null,
    seats: ['A', 'B'].map((name, side) => ({ name, side, score: 0, outcome: null, remaining: 60000, lives: 5 })),
    eligibleCount: 2,
    moves: [],
  };
}
describe('chain board', () => {
  it('uses the start response without immediately reading the same game again', async () => {
    post.mockResolvedValue({ data: { ...fixture(), scene: 'solo' } });
    renderAtRoute(<ChainPage />, { route: '/entertainment/cs-chain/solo', path: '/entertainment/cs-chain/:scene' });
    fireEvent.click(screen.getByRole('button', { name: '开始或继续' }));
    expect(await screen.findByRole('combobox')).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalledWith('/game/test/state');
  });

  it('shows both life totals and announces the opponent win when the last heart is lost', () => {
    const g = fixture();
    const board = render(<Board game={g} />);
    expect(screen.getAllByRole('img', { name: '剩余 5 / 5 颗心' })).toHaveLength(2);
    const seats = [{ ...g.seats[0], lives: 0, outcome: 'loss' as const },
      { ...g.seats[1], lives: 3, outcome: 'win' as const }];
    board.rerender(<Board game={{ ...g, seats, me: 1, finished: true, end: 'outOfLives' }} />);
    expect(screen.getByRole('img', { name: '剩余 0 / 5 颗心' })).toBeVisible();
    expect(screen.getByRole('img', { name: '剩余 3 / 5 颗心' })).toBeVisible();
    expect(screen.getByText('生命耗尽')).toBeVisible();
    expect(screen.getByRole('heading', { name: '胜利' })).toBeVisible();
    expect(screen.queryByRole('combobox')).toBeNull();
    board.rerender(<Board game={{ ...g, maxLives: null }} />);
    expect(screen.queryByRole('img')).toBeNull();
  });
  it('searches every eligible nickname, ignores IME confirmation and clears the field on handoff', async () => {
    const pick = vi.fn(),
      g = fixture(),
      v = render(<Board game={g} onPick={pick} />);
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'ＳＩｍ' } });
    expect(await screen.findByRole('option', { name: 's1mple' })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(pick).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(pick).toHaveBeenCalledWith(1);
    v.rerender(<Board game={{ ...g, turn: 1, active: 1 }} onPick={pick} />);
    expect(input).toBeDisabled();
    expect(input).toHaveValue('');
  });
  it('keeps the typed name on a rejected answer and shows draws in the result', () => {
    const g = fixture(),
      v = render(<Board game={g} />);
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'niko' } });
    v.rerender(<Board game={g} feedback="repeat" />);
    expect(input).toHaveValue('niko');
    expect(screen.getByRole('status')).toHaveTextContent('已经答过');
    v.rerender(
      <Board
        game={{ ...g, finished: true, end: 'full', seats: g.seats.map((s) => ({ ...s, outcome: 'draw' })) }}
      />,
    );
    expect(screen.getByRole('heading', { name: '平局' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(countdown(-1)).toBe('0:00');
  });
});
