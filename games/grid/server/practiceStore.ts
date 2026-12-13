import { redisKey } from '../../../server/src/redis';
import { createSlottedPracticeStore } from '../../../server/src/services/activeStore';
import type { Difficulty, Move, Puzzle } from './rules';

export interface GridPracticeState {
  id: string;
  owner: string;
  difficulty: Difficulty;
  puzzleId: string;
  puzzle: Puzzle;
  roster: string;
  moves: Move[];
  score: number;
  version: number;
  createdAt: number;
  expiresAt: number;
  leftAt: number | null;
  replacementId?: string | null;
  closed?: boolean;
}

const CLOSED_RECEIPT_TTL_SECONDS = 1800;

export const GRID_PRACTICE_PRESENCE_KEY = () => redisKey('presence:grid:practice');

const store = createSlottedPracticeStore<
  GridPracticeState,
  Difficulty,
  Pick<GridPracticeState, 'id' | 'owner' | 'difficulty'>
>({
  presenceKey: GRID_PRACTICE_PRESENCE_KEY,
  gameKey: (id) => redisKey(`grid:practice:game:${id}`),
  slotKey: (owner, difficulty) => redisKey(`grid:practice:slot:${owner}:${difficulty}`),
  slotIdFromState: (state) => state.difficulty,
  slotIdFromDeleteTarget: (state) => state.difficulty,
  closedReceiptTtlSeconds: CLOSED_RECEIPT_TTL_SECONDS,
  defaultUpdateSlot: true,
});

export const readGridPracticeGame = store.readGame;
export const readGridPracticeSlot = store.readSlot;
export const saveGridPracticeGame = store.saveGame;
export const deleteGridPracticeGame = store.deleteGame;
export const countActiveGridPractice = store.countActive;
