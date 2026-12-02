export const MODES = ['easy', 'normal', 'hard', 'historian'] as const;
export type Mode = (typeof MODES)[number];
export const HANDS = [5, 7] as const;
export type Hand = (typeof HANDS)[number];
export const BEST_OF = [1, 3, 5, 7] as const;
export type BestOf = (typeof BEST_OF)[number];
export interface Series {
  bestOf: BestOf;
  number: number;
  wins: [number, number];
  status: 'active' | 'won' | 'forfeit' | 'expired';
  winner: 0 | 1 | null;
  roundResult: { outcome: 'win' | 'tie' | 'timeout' | 'interrupted'; winner: 0 | 1 | null } | null;
}
export interface SeriesRecord extends Series {
  names: [string, string];
  side: 0 | 1;
}
type Availability = Partial<Record<Mode, boolean>>;
export type PoolSummary = Partial<Record<Mode, number>> & {
  rule?: number;
  availability?: Availability;
  availabilityByHand?: Partial<Record<Hand, Availability>>;
};
export type Importance = 'historical' | 'important' | 'general' | 'routine' | 'reference';
export type Scene = 'practice' | 'daily' | 'friend';

export function modeLabel(mode: Mode, rule?: number) {
  if (rule === 1 && mode === 'normal') return 'timeline.legacyNormal';
  if (rule === 1 && mode === 'hard') return 'timeline.legacyHard';
  return `timeline.${mode}` as const;
}

export function modeRuleLabel(mode: Mode, hand: Hand) {
  return hand === 7 ? `timeline.rule_7_${mode}` as const : `timeline.rule_${mode}` as const;
}

export interface Card {
  key: string;
  cn: string;
  en: string;
  category: string;
  image?: string;
  date?: string;
  kind?: string;
  url?: string | null;
  importance?: Importance;
}
export interface Result {
  autoSubmitted?: boolean;
  score: number;
  pairs: number;
  totalPairs: number;
  order: string[];
  correct: string[];
  mistake: { first: string; second: string; days: number } | null;
}
export interface Game {
  gameId: string;
  scene: Scene;
  mode: Mode;
  hand?: Hand;
  status: string;
  day: string | null;
  release: string;
  rule: number;
  gap: number;
  cards: Card[];
  submittedOrder?: string[];
  draft?: Draft;
  result: Result | null;
  series?: SeriesRecord;
}
export interface Draft {
  revision: number;
  order: string[];
}
export function timelineDraftKey(identity: string, game: Game) {
  return ['timeline:draft', identity, game.gameId, game.release, game.rule].join(':');
}
export interface Member {
  name: string;
  me: boolean;
  left: boolean;
  ready: boolean;
  vote: boolean;
  online: boolean;
  submitted: boolean;
  score: number | null;
}
export interface Room {
  id: string;
  code: string;
  round: string;
  revision: number;
  series?: Series;
  mode: Mode;
  hand?: Hand;
  deadline: number;
  serverTime?: number;
  phase: string;
  host: boolean;
  players: Member[];
  game: Game | null;
}
export function read(key: string) {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
export function write(key: string, value: string | null) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    /* Session storage is optional. */
  }
}
export const roomKey = (id: number | null | undefined) => 'timeline:room:' + (id ?? 'guest');

export interface Summary {
  completed: number;
  perfect: number;
  abandoned: number;
  hitRate: number;
  perfectRate: number;
  pairRate: number;
}
