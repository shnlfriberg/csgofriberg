import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '../../src/i18n';
import Board, { countdown } from '../../src/cs-chain/Board';
import type { Game } from '../../src/cs-chain/types';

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
    feedback: null,
    seats: ['A', 'B'].map((name, side) => ({ name, side, score: 0, outcome: null, remaining: 60000 })),
    roster: [
      { id: 1, nickname: 's1mple' },
      { id: 2, nickname: 'NiKo' },
    ],
    moves: [],
  };
}
describe('chain board', () => {
  it('searches every eligible nickname, ignores IME confirmation and clears the field on handoff', () => {
    const pick = vi.fn(),
      g = fixture(),
      v = render(<Board game={g} onPick={pick} />);
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'ＳＩｍ' } });
    expect(screen.getByRole('option', { name: 's1mple' })).toBeInTheDocument();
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
