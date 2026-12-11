import { describe, expect, it } from 'vitest';
import { cluesCanCross, generate, type Group, type Header } from '../../src/grid/rules';

const clue = (kind: string, value: string): Header => ({ kind, value });
const ratings = ['ratingLow', 'ratingHigh', 'cs2Low', 'cs2High'];
const pairs = [
  [clue('appearances', '5'), clue('appearances', '10')],
  [clue('major', '1'), clue('major', '3')],
  [clue('top', '1'), clue('top', '20')],
  [clue('earnings', '100000'), clue('earnings', '250000')],
  [clue('maps', '500'), clue('maps', '1000')],
  [clue('role', 'awper'), clue('role', 'igl-awper')],
  [clue('country', 'Sweden'), clue('country', 'Denmark')],
  [clue('retired', '1'), clue('retired', '1')],
  [clue('team', 'Falcons'), clue('team', 'Falcons')],
  ...ratings.flatMap(a => ratings.map(b => [clue(a, '0.95'), clue(b, '1.10')])),
];

describe('grid clue axes', () => {
  it.each(pairs)('keeps %j and %j off opposite axes in either order', (a, b) => {
    expect(cluesCanCross(a, b)).toBe(false);
    expect(cluesCanCross(b, a)).toBe(false);
  });

  it('allows independent club memberships and distinct Major statistics to intersect', () => {
    expect(cluesCanCross(clue('team', 'Falcons'), clue('team', 'FaZe'))).toBe(true);
    expect(cluesCanCross(clue('appearances', '5'), clue('major', '1'))).toBe(true);
  });

  it('rejects crossed ratings even when the source makes all nine intersections look playable', () => {
    const headers = [clue('ratingLow', '1.00'), clue('team', 'A'), clue('role', 'awper'),
      clue('cs2High', '1.10'), clue('country', 'Sweden'), clue('major', '1')];
    const pool: Group[] = headers.map((header, bit) => ({
      header, members: new Set(Array.from({ length: 64 }, (_, i) => i + 1).filter(id => ((id - 1) >> bit) & 1)),
    }));
    expect(() => generate(pool, null, [], () => 0)).toThrow('GRID_NO_PUZZLE');
    pool[3].header = clue('appearances', '10');
    expect(generate(pool, null, [], () => 0).answers.map(ids => ids.length)).toEqual(Array(9).fill(16));
  });
});
