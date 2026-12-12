import { config } from '../config';
import { evalCommandScript, redis, redisKey } from '../redis';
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

const FALLBACK_MAX_ENTRIES = 10_000;
const CLOSED_RECEIPT_TTL_SECONDS = 1800;

const fallback = new Map<string, { value: string; expiresAt: number }>();

export const GRID_PRACTICE_PRESENCE_KEY = () => redisKey('presence:grid:practice');

function gameKey(id: string): string {
  return redisKey(`grid:practice:game:${id}`);
}

function slotKey(owner: string, difficulty: Difficulty): string {
  return redisKey(`grid:practice:slot:${owner}:${difficulty}`);
}

function stateClient() {
  const client = redis();
  if (!client && config.redisRequired) throw new Error('REDIS_UNAVAILABLE');
  return client;
}

function readFallback(key: string): string | null {
  const item = fallback.get(key);
  if (!item) return null;
  if (item.expiresAt <= Date.now()) {
    fallback.delete(key);
    return null;
  }
  return item.value;
}

function writeFallback(key: string, value: string, ttlSeconds: number): void {
  const now = Date.now();
  fallback.delete(key);
  if (fallback.size >= FALLBACK_MAX_ENTRIES) {
    for (const [entryKey, item] of fallback) {
      if (item.expiresAt <= now) fallback.delete(entryKey);
    }
    while (fallback.size >= FALLBACK_MAX_ENTRIES) {
      const oldest = fallback.keys().next().value;
      if (oldest === undefined) break;
      fallback.delete(oldest);
    }
  }
  fallback.set(key, { value, expiresAt: now + ttlSeconds * 1000 });
}

export async function readGridPracticeGame(id: string): Promise<GridPracticeState | null> {
  const client = stateClient();
  const raw = client ? await client.get(gameKey(id)) : readFallback(`game:${id}`);
  return raw ? (JSON.parse(raw) as GridPracticeState) : null;
}

export async function readGridPracticeSlot(
  owner: string,
  difficulty: Difficulty,
): Promise<string | null> {
  const client = stateClient();
  const value = client
    ? await client.get(slotKey(owner, difficulty))
    : readFallback(`slot:${owner}:${difficulty}`);
  return value ?? null;
}

export async function saveGridPracticeGame(
  state: GridPracticeState,
  options?: { updateSlot?: boolean },
): Promise<void> {
  const client = stateClient();
  const isClosed = Boolean(state.closed);
  const ttlSeconds = isClosed
    ? CLOSED_RECEIPT_TTL_SECONDS
    : Math.max(60, Math.ceil((state.expiresAt - Date.now()) / 1000));
  const shouldUpdateSlot = options?.updateSlot ?? !isClosed;
  const serialized = JSON.stringify(state);

  if (client) {
    const batch = client.multi().set(gameKey(state.id), serialized, { EX: ttlSeconds });
    if (shouldUpdateSlot && !isClosed) {
      batch.set(slotKey(state.owner, state.difficulty), state.id, { EX: ttlSeconds });
    }
    if (isClosed) {
      batch.zRem(GRID_PRACTICE_PRESENCE_KEY(), state.id);
    } else {
      batch.zAdd(GRID_PRACTICE_PRESENCE_KEY(), { score: state.expiresAt, value: state.id });
    }
    await batch.exec();
    return;
  }

  writeFallback(`game:${state.id}`, serialized, ttlSeconds);
  if (shouldUpdateSlot && !isClosed) {
    writeFallback(`slot:${state.owner}:${state.difficulty}`, state.id, ttlSeconds);
  }
}

export async function deleteGridPracticeGame(
  state: Pick<GridPracticeState, 'id' | 'owner' | 'difficulty'>,
): Promise<void> {
  const client = stateClient();
  if (client) {
    await evalCommandScript(
      'grid-practice-delete-v1',
      `redis.call('ZREM', KEYS[3], ARGV[1])
       if redis.call('get', KEYS[2]) == ARGV[1] then
         redis.call('del', KEYS[2])
       end
       return redis.call('del', KEYS[1])`,
      [gameKey(state.id), slotKey(state.owner, state.difficulty), GRID_PRACTICE_PRESENCE_KEY()],
      [state.id],
    );
    return;
  }

  fallback.delete(`game:${state.id}`);
  const sKey = `slot:${state.owner}:${state.difficulty}`;
  const slotEntry = fallback.get(sKey);
  if (slotEntry && slotEntry.value === state.id) {
    fallback.delete(sKey);
  }
}

export async function countActiveGridPractice(now = Date.now()): Promise<number> {
  const client = stateClient();
  if (client) {
    return Number(await client.zCount(GRID_PRACTICE_PRESENCE_KEY(), now + 1, '+inf'));
  }
  let count = 0;
  for (const [key, item] of fallback) {
    if (!key.startsWith('game:')) continue;
    if (item.expiresAt <= now) continue;
    const state = JSON.parse(item.value) as GridPracticeState;
    if (!state.closed && state.expiresAt > now) count++;
  }
  return count;
}
