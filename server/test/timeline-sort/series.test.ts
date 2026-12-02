import { describe, expect, it } from 'vitest';
import { newSeries, scoreRound } from '../../src/timeline-sort/series';

describe.each([1, 3, 5, 7] as const)('BO%i', (format) => {
  it('ignores repeated ties and ends exactly when a side reaches the wins required', () => {
    const s = newSeries(format);
    for (let i = 0; i <= format; i++) {
      s.roundResult = null;
      scoreRound(s, 2, 2);
      expect(s.wins).toEqual([0, 0]);
    }
    const target = (format + 1) / 2;
    for (let win = 1; win <= target; win++) {
      if (win < target) {
        s.roundResult = null;
        scoreRound(s, 5, 0);
      }
      s.roundResult = null;
      scoreRound(s, 0, 3);
      scoreRound(s, 0, 3);
      expect(s.status).toBe(win === target ? 'won' : 'active');
    }
    expect(s.wins).toEqual([target - 1, target]);
    expect(s.winner).toBe(1);
  });
});
it('scores both zeroes as a tie and a real position advantage as a win', () => {
  const s = newSeries(1);
  scoreRound(s, 0, 0);
  expect(s.roundResult).toEqual({ outcome: 'tie', winner: null });
  s.roundResult = null;
  scoreRound(s, 0, 1);
  expect(s.wins).toEqual([0, 1]);
  expect(s.roundResult).toEqual({ outcome: 'win', winner: 1 });
});
