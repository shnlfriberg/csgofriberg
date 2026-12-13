import { redisKey } from '../../../server/src/redis';
import { createSlottedPracticeStore } from '../../../server/src/services/activeStore';
import type { Deck, HandSize, Mode } from './rules';

export interface TimelinePracticeState {
  id: string;
  owner: string;
  displayName: string;
  userId: number | null;
  mode: Mode;
  size: HandSize;
  deck: Deck;
  draft: { revision: number; order: string[] } | null;
  createdAt: number;
  expiresAt: number;
  soloLeftAt: number | null;
}

export const TIMELINE_PRACTICE_PRESENCE_KEY = () => redisKey('presence:timeline:practice');

function practiceSlotMode(mode: Mode, size: HandSize): string {
  if ((mode === 'normal' && size === 5) || (mode === 'hard' && size === 7)) return mode;
  return `${mode}:${size}`;
}

const store = createSlottedPracticeStore<
  TimelinePracticeState,
  string,
  Pick<TimelinePracticeState, 'id' | 'owner' | 'mode' | 'size'>
>({
  presenceKey: TIMELINE_PRACTICE_PRESENCE_KEY,
  gameKey: (id) => redisKey(`timeline:practice:game:${id}`),
  slotKey: (owner, slotKey) => redisKey(`timeline:practice:slot:${owner}:${slotKey}`),
  slotIdFromState: (state) => practiceSlotMode(state.mode, state.size),
  slotIdFromDeleteTarget: (state) => practiceSlotMode(state.mode, state.size),
  defaultUpdateSlot: false,
});

export const readTimelinePracticeGame = store.readGame;
export const readTimelinePracticeSlot = store.readSlot;
export const saveTimelinePracticeGame = store.saveGame;
export const deleteTimelinePracticeGame = store.deleteGame;
export const countActiveTimelinePractice = store.countActive;
export const expireTimelinePracticeGames = store.expireGames;
