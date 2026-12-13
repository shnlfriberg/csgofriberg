import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const bestOf = z.union([z.literal(1), z.literal(3), z.literal(5), z.literal(7)]);
export type BestOf = z.infer<typeof bestOf>;
export type Side = 0 | 1;
export interface Series {
  id: string;
  bestOf: BestOf;
  number: number;
  wins: [number, number];
  status: 'active' | 'won' | 'forfeit' | 'expired';
  winner: Side | null;
  roundResult: { outcome: 'win' | 'tie' | 'timeout' | 'interrupted'; winner: Side | null } | null;
}

export function newSeries(format: BestOf): Series {
  return { id: randomUUID(), bestOf: format, number: 0, wins: [0, 0], status: 'active', winner: null, roundResult: null };
}

export function scoreRound(series: Series, a: number, b: number) {
  if (series.status !== 'active' || series.roundResult) return;
  if (a === b) {
    series.roundResult = { outcome: 'tie', winner: null };
    return;
  }
  const side = a > b ? 0 : 1;
  series.roundResult = { outcome: 'win', winner: side };
  series.wins[side]++;
  if (series.wins[side] === (series.bestOf + 1) / 2) {
    series.status = 'won';
    series.winner = side;
  }
}
