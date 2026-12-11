export type Header = { kind: string; value: string; image?: string };
export type Person = { id: number; nickname: string; portrait?: string };
export type Game = {
  variant: 'grid';
  gameId: string;
  difficulty: 'beginner' | 'normal';
  mode: 'daily' | 'practice';
  day: string | null;
  headers: Header[];
  version: number;
  people: Person[];
  guessCount: number;
  score: number;
  finished: boolean;
  expiresAt: number | null;
  cells: ({ playerId: number; correct: boolean } | null)[];
  answers?: number[][];
  guesses?: { cell: number; playerId: number; correct: boolean }[];
};
export type Details = {
  total: number | null;
  correct: number | null;
  answers: {
    playerId: number;
    count: number;
    reasons: { value: string | number; source?: string; evidence?: { source: string; label: string }[] }[];
  }[];
};
export type Career = { played: number; average: number; best: number; perfect: number };
export type GridRecord = {
  id: string; mode: Game['mode']; difficulty: Game['difficulty']; day: string | null; score: number; created_at: number | string;
};
export type Summary = {
  personal: Career;
  days: number;
  best: number;
  streak: number;
  totals: { mode: string; played: number; average: number; best: number }[];
};
