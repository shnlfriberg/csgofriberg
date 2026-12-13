export type FeedbackLevel = 'correct' | 'close' | 'wrong';

export interface AttributeFeedback {
  value: string | number | boolean;
  level: FeedbackLevel;
  /** 数值型属性的方向提示: higher = 目标比猜测大 */
  hint?: 'higher' | 'lower';
}

export interface GuessFeedback {
  playerId: number;
  nickname: string;
  correct: boolean;
  attributes: {
    nationality: AttributeFeedback;
    /** Populated on single-player guesses; omitted on multiplayer visibleGuess payloads. */
    region?: AttributeFeedback;
    team: AttributeFeedback;
    age: AttributeFeedback;
    role: AttributeFeedback;
    majorChampionships: AttributeFeedback;
    majorAppearances: AttributeFeedback;
    isActive: AttributeFeedback;
  };
}

export type HiddenAttributeFeedback = Pick<AttributeFeedback, 'level' | 'hint'>;

export interface HiddenGuessFeedback {
  hidden: true;
  correct: boolean;
  attributes: {
    nationality: HiddenAttributeFeedback;
    team: HiddenAttributeFeedback;
    age: HiddenAttributeFeedback;
    role: HiddenAttributeFeedback;
    majorChampionships: HiddenAttributeFeedback;
    majorAppearances: HiddenAttributeFeedback;
    isActive: HiddenAttributeFeedback;
  };
}

export type MultiplayerGuessFeedback = GuessFeedback | HiddenGuessFeedback;

export interface PlayerInfo {
  id: number;
  nickname: string;
  nationality: string;
  region: string;
  team: string;
  age: number;
  role: string;
  majorChampionships: number;
  majorAppearances: number;
  difficulties?: string[];
  isActive: boolean;
}

export const SOUP_MAX_ATTEMPTS = 24;

export const SOUP_FIELDS = [
  'team',
  'nationality',
  'role',
  'isActive',
  'age',
  'majorChampionships',
  'majorAppearances',
] as const;

export type SoupField = (typeof SOUP_FIELDS)[number];

export interface SoupOptions {
  teams: string[];
  countries: Array<{ nationality: string; region: string }>;
}

export type SoupEvent = {
  requestId: string;
  elapsedMs: number;
} & (
  | {
      type: 'question';
      field: SoupField;
      value: string | number | boolean;
      level: FeedbackLevel;
      hint?: AttributeFeedback['hint'];
    }
  | { type: 'guess'; playerId: number; nickname: string; correct: boolean }
  | { type: 'giveup' }
);

export interface SoupGame {
  gameId: string;
  mode: string;
  variant: 'turtle-soup';
  version: number;
  status: 'playing' | 'won' | 'lost';
  maxQuestions: number;
  remainingQuestions: number;
  questionCount: number;
  guessCount: number;
  guessUnlocked: boolean;
  events: SoupEvent[];
  answer?: PlayerInfo;
  recorded?: boolean;
}

export interface SoupDelta {
  gameId: string;
  variant: 'turtle-soup';
  base: number;
  version: number;
  status: SoupGame['status'];
  remainingQuestions: number;
  questionCount: number;
  guessCount: number;
  guessUnlocked: boolean;
  event: SoupEvent;
  answer?: PlayerInfo;
  recorded?: boolean;
}

export type SoupResponse = SoupGame | SoupDelta;

export const TIMELINE_HAND_SIZES = [5, 7] as const;
export type TimelineHandSize = (typeof TIMELINE_HAND_SIZES)[number];
