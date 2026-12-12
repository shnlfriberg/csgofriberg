import { config } from '../config';
import { evalCommandScript, redis, redisKey } from '../redis';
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

const FALLBACK_MAX_ENTRIES = 10_000;
const fallbackGames = new Map<string, { value: string; expiresAt: number; stateExpiresAt: number }>();
const fallbackSlots = new Map<string, { value: string; expiresAt: number }>();

function stateClient() {
  const client = redis();
  if (!client && config.redisRequired) throw new Error('REDIS_UNAVAILABLE');
  return client;
}

function practiceSlotMode(mode: Mode, size: HandSize): string {
  if ((mode === 'normal' && size === 5) || (mode === 'hard' && size === 7)) return mode;
  return `${mode}:${size}`;
}

function gameKey(id: string): string {
  return redisKey(`timeline:practice:game:${id}`);
}

function slotRedisKey(owner: string, slotKey: string): string {
  return redisKey(`timeline:practice:slot:${owner}:${slotKey}`);
}

function setBounded<T extends { expiresAt: number }>(
  store: Map<string, T>,
  key: string,
  entry: T,
  now: number,
): void {
  store.delete(key);
  if (store.size >= FALLBACK_MAX_ENTRIES) {
    for (const [id, item] of store) {
      if (item.expiresAt <= now) store.delete(id);
    }
    while (store.size >= FALLBACK_MAX_ENTRIES) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
  }
  store.set(key, entry);
}

export async function readTimelinePracticeGame(id: string): Promise<TimelinePracticeState | null> {
  const client = stateClient();
  if (client) {
    const raw = await client.get(gameKey(id));
    return raw ? (JSON.parse(raw) as TimelinePracticeState) : null;
  }
  const item = fallbackGames.get(id);
  if (!item || item.expiresAt <= Date.now()) return null;
  return JSON.parse(item.value) as TimelinePracticeState;
}

export async function readTimelinePracticeSlot(owner: string, slotKey: string): Promise<string | null> {
  const client = stateClient();
  if (client) {
    return await client.get(slotRedisKey(owner, slotKey));
  }
  const item = fallbackSlots.get(`${owner}:${slotKey}`);
  if (!item || item.expiresAt <= Date.now()) return null;
  return item.value;
}

export async function saveTimelinePracticeGame(
  state: TimelinePracticeState,
  options?: { updateSlot?: boolean },
): Promise<void> {
  const now = Date.now();
  const ttl = Math.max(60, Math.ceil((state.expiresAt - now) / 1000));
  const raw = JSON.stringify(state);
  const slotKey = practiceSlotMode(state.mode, state.size);
  const client = stateClient();
  if (client) {
    const batch = client
      .multi()
      .set(gameKey(state.id), raw, { EX: ttl })
      .zAdd(TIMELINE_PRACTICE_PRESENCE_KEY(), { score: state.expiresAt, value: state.id });
    if (options?.updateSlot) {
      batch.set(slotRedisKey(state.owner, slotKey), state.id, { EX: ttl });
    }
    await batch.exec();
    return;
  }
  const fallbackExpiresAt = Math.max(state.expiresAt, now + ttl * 1000);
  setBounded(
    fallbackGames,
    state.id,
    { value: raw, expiresAt: fallbackExpiresAt, stateExpiresAt: state.expiresAt },
    now,
  );
  if (options?.updateSlot) {
    setBounded(fallbackSlots, `${state.owner}:${slotKey}`, { value: state.id, expiresAt: fallbackExpiresAt }, now);
  }
}

export async function deleteTimelinePracticeGame(
  state: Pick<TimelinePracticeState, 'id' | 'owner' | 'mode' | 'size'>,
): Promise<void> {
  const slotKey = practiceSlotMode(state.mode, state.size);
  const client = stateClient();
  if (client) {
    await evalCommandScript(
      'timeline-practice-delete-v1',
      `redis.call('DEL', KEYS[1])
       redis.call('ZREM', KEYS[3], ARGV[1])
       if redis.call('GET', KEYS[2]) == ARGV[1] then
         redis.call('DEL', KEYS[2])
       end
       return 1`,
      [gameKey(state.id), slotRedisKey(state.owner, slotKey), TIMELINE_PRACTICE_PRESENCE_KEY()],
      [state.id],
    );
    return;
  }
  fallbackGames.delete(state.id);
  const fallbackSlotKey = `${state.owner}:${slotKey}`;
  if (fallbackSlots.get(fallbackSlotKey)?.value === state.id) {
    fallbackSlots.delete(fallbackSlotKey);
  }
}

export async function countActiveTimelinePractice(now = Date.now()): Promise<number> {
  const client = stateClient();
  if (client) return client.zCount(TIMELINE_PRACTICE_PRESENCE_KEY(), now + 1, '+inf');
  let count = 0;
  for (const item of fallbackGames.values()) {
    if (item.expiresAt > now && item.stateExpiresAt > now) count++;
  }
  return count;
}

export async function expireTimelinePracticeGames(now = Date.now()): Promise<void> {
  const client = stateClient();
  if (client) {
    for (;;) {
      const expiredIds = await client.zRangeByScore(
        TIMELINE_PRACTICE_PRESENCE_KEY(),
        '-inf',
        now,
        { LIMIT: { offset: 0, count: 100 } },
      );
      if (!expiredIds.length) break;
      const raws = await client.mGet(expiredIds.map((id) => gameKey(id)));
      const slotChecks: Array<{ id: string; owner: string; slotKey: string }> = [];
      for (let i = 0; i < expiredIds.length; i++) {
        const raw = raws[i];
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw) as TimelinePracticeState;
          if (parsed.expiresAt <= now) {
            slotChecks.push({
              id: expiredIds[i],
              owner: parsed.owner,
              slotKey: practiceSlotMode(parsed.mode, parsed.size),
            });
          }
        } catch {
          // Malformed entry; still cleaned up below.
        }
      }
      const batch = client.multi();
      batch.zRem(TIMELINE_PRACTICE_PRESENCE_KEY(), expiredIds);
      for (const id of expiredIds) batch.del(gameKey(id));
      await batch.exec();
      if (slotChecks.length) {
        const slotKeys = slotChecks.map((s) => slotRedisKey(s.owner, s.slotKey));
        const currentSlots = await client.mGet(slotKeys);
        const toDelete: string[] = [];
        for (let i = 0; i < slotChecks.length; i++) {
          if (currentSlots[i] === slotChecks[i].id) toDelete.push(slotKeys[i]);
        }
        if (toDelete.length) await client.del(toDelete);
      }
      if (expiredIds.length < 100) break;
    }
    return;
  }
  for (const [id, item] of fallbackGames) {
    if (item.expiresAt <= now || item.stateExpiresAt <= now) {
      fallbackGames.delete(id);
      try {
        const parsed = JSON.parse(item.value) as TimelinePracticeState;
        const slotKey = `${parsed.owner}:${practiceSlotMode(parsed.mode, parsed.size)}`;
        if (fallbackSlots.get(slotKey)?.value === id) fallbackSlots.delete(slotKey);
      } catch {
        // ignore
      }
    }
  }
  for (const [key, item] of fallbackSlots) {
    if (item.expiresAt <= now) fallbackSlots.delete(key);
  }
}
