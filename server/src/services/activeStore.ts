import { config } from '../config';
import { evalCommandScript, redis } from '../redis';

export const ACTIVE_STORE_FALLBACK_MAX = 10_000;

export interface FallbackValueEntry {
  value: string;
  expiresAt: number;
}

export interface DeleteStateWithOptionalSlotOptions {
  gameKey: string;
  member: string;
  presenceZsetKey?: string;
  slotKey?: string | null;
  extraDelKeys?: string[];
  extraZsetKeys?: string[];
}

export interface SlottedPracticeState {
  id: string;
  owner: string;
  expiresAt: number;
  closed?: boolean;
}

export interface SlottedPracticeStoreSpec<
  TState extends SlottedPracticeState,
  TSlot extends string = string,
  TDeleteTarget extends Pick<SlottedPracticeState, 'id' | 'owner'> = TState,
> {
  presenceKey: () => string;
  gameKey: (id: string) => string;
  slotKey: (owner: string, slotId: TSlot) => string;
  slotIdFromState: (state: TState) => TSlot;
  slotIdFromDeleteTarget?: (target: TDeleteTarget) => TSlot;
  closedReceiptTtlSeconds?: number;
  defaultUpdateSlot?: boolean;
  maxFallbackEntries?: number;
}

export interface SlottedPracticeStore<
  TState extends SlottedPracticeState,
  TSlot extends string = string,
  TDeleteTarget extends Pick<SlottedPracticeState, 'id' | 'owner'> = TState,
> {
  readGame: (id: string) => Promise<TState | null>;
  readSlot: (owner: string, slotId: TSlot) => Promise<string | null>;
  saveGame: (state: TState, options?: { updateSlot?: boolean }) => Promise<void>;
  deleteGame: (target: TDeleteTarget) => Promise<void>;
  countActive: (now?: number) => Promise<number>;
  expireGames: (now?: number) => Promise<void>;
}

const DELETE_WITH_SLOT_SCRIPT = `local member = ARGV[1]
local delCount = tonumber(ARGV[2]) or 0
local zsetCount = tonumber(ARGV[3]) or 0
for i = 1, delCount do
  redis.call('DEL', KEYS[i])
end
for i = delCount + 1, delCount + zsetCount do
  redis.call('ZREM', KEYS[i], member)
end
local slotIndex = delCount + zsetCount + 1
if #KEYS >= slotIndex and redis.call('GET', KEYS[slotIndex]) == member then
  redis.call('DEL', KEYS[slotIndex])
end
return 1`;

const RELEASE_CODE_SCRIPT = `if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

export function requireStateClient() {
  const client = redis();
  if (!client && config.redisRequired) throw new Error('REDIS_UNAVAILABLE');
  return client;
}

export function setBoundedEntry<T extends { expiresAt: number }>(
  store: Map<string, T>,
  key: string,
  entry: T,
  now: number,
  maxEntries = ACTIVE_STORE_FALLBACK_MAX,
): void {
  store.delete(key);
  if (store.size >= maxEntries) {
    for (const [entryKey, item] of store) {
      if (item.expiresAt <= now) store.delete(entryKey);
    }
    while (store.size >= maxEntries) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
  }
  store.set(key, entry);
}

export async function deleteStateWithOptionalSlot(
  options: DeleteStateWithOptionalSlotOptions,
): Promise<void> {
  const delKeys = [options.gameKey, ...(options.extraDelKeys ?? [])];
  const zsetKeys = [
    ...(options.presenceZsetKey ? [options.presenceZsetKey] : []),
    ...(options.extraZsetKeys ?? []),
  ];
  const keys = [...delKeys, ...zsetKeys];
  if (options.slotKey) keys.push(options.slotKey);
  await evalCommandScript(
    'active-store-delete-with-slot-v1',
    DELETE_WITH_SLOT_SCRIPT,
    keys,
    [options.member, String(delKeys.length), String(zsetKeys.length)],
  );
}

export async function reserveRedisCode(
  codeKey: string,
  roomId: string,
  ttlSeconds: number,
  fallbackMap: Map<string, FallbackValueEntry>,
  fallbackKey: string,
  now = Date.now(),
): Promise<boolean> {
  const ttl = Math.max(60, Math.ceil(ttlSeconds));
  const client = requireStateClient();
  if (client) {
    const res = await client.set(codeKey, roomId, { NX: true, EX: ttl });
    return res === 'OK';
  }
  const existing = fallbackMap.get(fallbackKey);
  if (existing && existing.expiresAt > now) return false;
  setBoundedEntry(fallbackMap, fallbackKey, { value: roomId, expiresAt: now + ttl * 1000 }, now);
  return true;
}

export async function releaseRedisCode(
  codeKey: string,
  roomId: string,
  fallbackMap: Map<string, FallbackValueEntry>,
  fallbackKey: string,
): Promise<void> {
  const client = requireStateClient();
  if (client) {
    await evalCommandScript(
      'active-store-release-code-v1',
      RELEASE_CODE_SCRIPT,
      [codeKey],
      [roomId],
    );
    return;
  }
  if (fallbackMap.get(fallbackKey)?.value === roomId) {
    fallbackMap.delete(fallbackKey);
  }
}

export function createSlottedPracticeStore<
  TState extends SlottedPracticeState,
  TSlot extends string = string,
  TDeleteTarget extends Pick<SlottedPracticeState, 'id' | 'owner'> = TState,
>(
  spec: SlottedPracticeStoreSpec<TState, TSlot, TDeleteTarget>,
): SlottedPracticeStore<TState, TSlot, TDeleteTarget> {
  const maxFallbackEntries = spec.maxFallbackEntries ?? ACTIVE_STORE_FALLBACK_MAX;
  const defaultUpdateSlot = spec.defaultUpdateSlot ?? false;
  const fallbackGames = new Map<
    string,
    { value: string; expiresAt: number; stateExpiresAt: number; closed: boolean }
  >();
  const fallbackSlots = new Map<string, FallbackValueEntry>();

  const fallbackSlotKey = (owner: string, slotId: TSlot) => `${owner}:${slotId}`;
  const deleteTargetSlotId = (target: TDeleteTarget): TSlot =>
    spec.slotIdFromDeleteTarget
      ? spec.slotIdFromDeleteTarget(target)
      : spec.slotIdFromState(target as unknown as TState);

  async function readGame(id: string): Promise<TState | null> {
    const client = requireStateClient();
    if (client) {
      const raw = await client.get(spec.gameKey(id));
      return raw ? (JSON.parse(raw) as TState) : null;
    }
    const item = fallbackGames.get(id);
    if (!item || item.expiresAt <= Date.now()) {
      fallbackGames.delete(id);
      return null;
    }
    return JSON.parse(item.value) as TState;
  }

  async function readSlot(owner: string, slotId: TSlot): Promise<string | null> {
    const client = requireStateClient();
    if (client) {
      return (await client.get(spec.slotKey(owner, slotId))) ?? null;
    }
    const key = fallbackSlotKey(owner, slotId);
    const item = fallbackSlots.get(key);
    if (!item || item.expiresAt <= Date.now()) {
      fallbackSlots.delete(key);
      return null;
    }
    return item.value;
  }

  async function saveGame(state: TState, options?: { updateSlot?: boolean }): Promise<void> {
    const now = Date.now();
    const isClosed = Boolean(state.closed);
    const ttlSeconds =
      isClosed && spec.closedReceiptTtlSeconds != null
        ? spec.closedReceiptTtlSeconds
        : Math.max(60, Math.ceil((state.expiresAt - now) / 1000));
    const shouldUpdateSlot = options?.updateSlot ?? (defaultUpdateSlot && !isClosed);
    const raw = JSON.stringify(state);
    const slotId = spec.slotIdFromState(state);
    const client = requireStateClient();
    if (client) {
      const batch = client.multi().set(spec.gameKey(state.id), raw, { EX: ttlSeconds });
      if (shouldUpdateSlot && !isClosed) {
        batch.set(spec.slotKey(state.owner, slotId), state.id, { EX: ttlSeconds });
      }
      if (isClosed) {
        batch.zRem(spec.presenceKey(), state.id);
      } else {
        batch.zAdd(spec.presenceKey(), { score: state.expiresAt, value: state.id });
      }
      await batch.exec();
      return;
    }
    const fallbackExpiresAt = isClosed
      ? now + ttlSeconds * 1000
      : Math.max(state.expiresAt, now + ttlSeconds * 1000);
    setBoundedEntry(
      fallbackGames,
      state.id,
      { value: raw, expiresAt: fallbackExpiresAt, stateExpiresAt: state.expiresAt, closed: isClosed },
      now,
      maxFallbackEntries,
    );
    if (shouldUpdateSlot && !isClosed) {
      setBoundedEntry(
        fallbackSlots,
        fallbackSlotKey(state.owner, slotId),
        { value: state.id, expiresAt: fallbackExpiresAt },
        now,
        maxFallbackEntries,
      );
    }
  }

  async function deleteGame(target: TDeleteTarget): Promise<void> {
    const slotId = deleteTargetSlotId(target);
    const client = requireStateClient();
    if (client) {
      await deleteStateWithOptionalSlot({
        gameKey: spec.gameKey(target.id),
        member: target.id,
        presenceZsetKey: spec.presenceKey(),
        slotKey: spec.slotKey(target.owner, slotId),
      });
      return;
    }
    fallbackGames.delete(target.id);
    const sKey = fallbackSlotKey(target.owner, slotId);
    if (fallbackSlots.get(sKey)?.value === target.id) {
      fallbackSlots.delete(sKey);
    }
  }

  async function countActive(now = Date.now()): Promise<number> {
    const client = requireStateClient();
    if (client) {
      return Number(await client.zCount(spec.presenceKey(), now + 1, '+inf'));
    }
    let count = 0;
    for (const item of fallbackGames.values()) {
      if (!item.closed && item.expiresAt > now && item.stateExpiresAt > now) count++;
    }
    return count;
  }

  async function expireGames(now = Date.now()): Promise<void> {
    const client = requireStateClient();
    if (client) {
      for (;;) {
        const expiredIds = await client.zRangeByScore(spec.presenceKey(), '-inf', now, {
          LIMIT: { offset: 0, count: 100 },
        });
        if (!expiredIds.length) break;
        const raws = await client.mGet(expiredIds.map((id) => spec.gameKey(id)));
        const slotChecks: Array<{ id: string; owner: string; slotId: TSlot }> = [];
        for (let i = 0; i < expiredIds.length; i++) {
          const raw = raws[i];
          if (!raw) continue;
          try {
            const parsed = JSON.parse(raw) as TState;
            if (!parsed.closed && parsed.expiresAt <= now) {
              slotChecks.push({
                id: expiredIds[i],
                owner: parsed.owner,
                slotId: spec.slotIdFromState(parsed),
              });
            }
          } catch {
            // Malformed entry; still cleaned up below.
          }
        }
        const batch = client.multi();
        batch.zRem(spec.presenceKey(), expiredIds);
        for (const id of expiredIds) batch.del(spec.gameKey(id));
        await batch.exec();
        if (slotChecks.length) {
          const slotKeys = slotChecks.map((s) => spec.slotKey(s.owner, s.slotId));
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
      if (item.expiresAt <= now || (!item.closed && item.stateExpiresAt <= now)) {
        fallbackGames.delete(id);
        if (!item.closed) {
          try {
            const parsed = JSON.parse(item.value) as TState;
            const sKey = fallbackSlotKey(parsed.owner, spec.slotIdFromState(parsed));
            if (fallbackSlots.get(sKey)?.value === id) fallbackSlots.delete(sKey);
          } catch {
            // ignore
          }
        }
      }
    }
    for (const [key, item] of fallbackSlots) {
      if (item.expiresAt <= now) fallbackSlots.delete(key);
    }
  }

  return {
    readGame,
    readSlot,
    saveGame,
    deleteGame,
    countActive,
    expireGames,
  };
}
