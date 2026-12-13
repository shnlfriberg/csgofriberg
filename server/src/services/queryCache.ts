import { randomUUID } from 'node:crypto';
import { evalCommandScript, redis, redisKey } from '../redis';

const MAX_LOCAL_ENTRIES = 10_000;
export const CACHE_GENERATION_TTL_SECONDS = 600;
export const RUNTIME_CONFIG_MODES_CACHE_KEY = 'runtime-config:modes:v1';
const STALE_L1_CAP_MS = 3_000;
const REFRESH_LOCK_TTL_SECONDS = 30;
const local = new Map<string, { value: unknown; expiresAt: number; staleUntil?: number }>();
const generations = new Map<string, { version: string; expiresAt: number }>();
const inFlight = new Map<string, { generation: string; promise: Promise<unknown> }>();
const refreshing = new Set<string>();

interface StaleEnvelope<T> {
  __swr: 1;
  v: T;
  freshUntil: number;
}

function isStaleEnvelope<T>(value: unknown): value is StaleEnvelope<T> {
  return Boolean(
    value &&
    typeof value === 'object' &&
    (value as Record<string, unknown>).__swr === 1 &&
    typeof (value as Record<string, unknown>).freshUntil === 'number'
  );
}

// Capture a nonempty random fence BEFORE reading SQL. Expiry/eviction can
// never make an old loader match a missing fence or a newly created one.
const read = `local generation = redis.call('GET', KEYS[2])
if not generation then
  generation = ARGV[1]
  redis.call('SET', KEYS[2], generation, 'EX', ARGV[2])
elseif redis.call('TTL', KEYS[2]) == -1 then
  redis.call('EXPIRE', KEYS[2], ARGV[2])
end
return {redis.call('GET', KEYS[1]) or false, generation}`;
const publish = `if redis.call('GET', KEYS[2]) == ARGV[1] then
  redis.call('EXPIRE', KEYS[2], ARGV[4])
  return redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]) end return nil`;
const invalidate = `redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[2]); return redis.call('DEL', KEYS[1])`;

function bound<T>(map: Map<string, T>): void {
  while (map.size > MAX_LOCAL_ENTRIES) map.delete(map.keys().next().value!);
}
function localGeneration(key: string): string {
  let fence = generations.get(key);
  if (!fence || fence.expiresAt <= Date.now()) {
    fence = { version: randomUUID(), expiresAt: Date.now() + CACHE_GENERATION_TTL_SECONDS * 1000 };
    generations.delete(key); generations.set(key, fence); bound(generations);
  }
  return fence.version;
}

export interface CacheOptions {
  localTtlMs?: number;
  /** Serve expired values immediately while refreshing in the background for up to this many seconds. */
  staleSeconds?: number;
}

export async function cached<T>(
  key: string,
  ttlSeconds: number,
  loader: () => Promise<T>,
  options?: CacheOptions
): Promise<T> {
  return cachedAt(redisKey(`cache:${key}`), ttlSeconds, loader, options);
}

function triggerBackgroundRefresh<T>(
  fullKey: string,
  generationKey: string,
  generation: string,
  ttlSeconds: number,
  staleSeconds: number,
  localTtlMs: number,
  loader: () => Promise<T>,
): void {
  if (refreshing.has(fullKey) || refreshing.size >= MAX_LOCAL_ENTRIES) return;
  refreshing.add(fullKey);
  const client = redis();
  const totalTtl = ttlSeconds + staleSeconds;
  const fenceTtl = Math.max(CACHE_GENERATION_TTL_SECONDS, totalTtl + 1);
  const lockKey = `${fullKey}:refresh-lock`;
  void (async () => {
    let locked = false;
    try {
      if (client) {
        const acquired = await client.set(lockKey, '1', { NX: true, EX: REFRESH_LOCK_TTL_SECONDS });
        if (acquired === null) return;
        locked = true;
      }
      const value = await loader();
      const now = Date.now();
      const freshUntil = now + ttlSeconds * 1000;
      if (client) {
        const payload: StaleEnvelope<T> = { __swr: 1, v: value, freshUntil };
        const published = await evalCommandScript('query-cache-publish-v2', publish,
          [fullKey, generationKey], [generation.slice(6), JSON.stringify(payload), String(totalTtl), String(fenceTtl)]);
        if (published !== null && localTtlMs > 0) {
          local.set(fullKey, { value, expiresAt: Math.min(now + localTtlMs, freshUntil) });
          bound(local);
        }
      } else if (generations.get(fullKey)?.version === generation.slice(6) && generations.get(fullKey)!.expiresAt > now) {
        local.set(fullKey, { value, expiresAt: freshUntil, staleUntil: now + totalTtl * 1000 });
        bound(local);
      }
    } catch (error) {
      console.warn('[queryCache:swr-refresh]', error);
    } finally {
      refreshing.delete(fullKey);
      if (client && locked) {
        await client.del(lockKey).catch(() => undefined);
      }
    }
  })();
}

async function cachedAt<T>(
  fullKey: string,
  ttlSeconds: number,
  loader: () => Promise<T>,
  options?: CacheOptions
): Promise<T> {
  const localTtlMs = options?.localTtlMs && options.localTtlMs > 0 ? options.localTtlMs : 0;
  const staleSeconds = options?.staleSeconds && options.staleSeconds > 0 ? options.staleSeconds : 0;
  const totalTtl = ttlSeconds + staleSeconds;
  const now = Date.now();
  const client = redis();
  if (client && localTtlMs > 0) {
    const localHit = local.get(fullKey);
    if (localHit && localHit.expiresAt > now) return localHit.value as T;
    local.delete(fullKey);
  }
  const generationKey = `${fullKey}:generation`;
  const fenceTtl = Math.max(CACHE_GENERATION_TTL_SECONDS, totalTtl + 1);
  let generation: string;
  if (client) {
    const [hit, version] = await evalCommandScript('query-cache-read-v2', read,
      [fullKey, generationKey], [randomUUID(), String(fenceTtl)]) as [string | null, string];
    generation = `redis:${version}`;
    if (hit !== null) {
      const parsed = JSON.parse(String(hit)) as T | StaleEnvelope<T>;
      if (staleSeconds > 0 && isStaleEnvelope<T>(parsed)) {
        const currentNow = Date.now();
        if (parsed.freshUntil > currentNow) {
          if (localTtlMs > 0) {
            local.set(fullKey, { value: parsed.v, expiresAt: Math.min(currentNow + localTtlMs, parsed.freshUntil) });
            bound(local);
          }
          return parsed.v;
        }
        triggerBackgroundRefresh(fullKey, generationKey, generation, ttlSeconds, staleSeconds, localTtlMs, loader);
        if (localTtlMs > 0) {
          local.set(fullKey, { value: parsed.v, expiresAt: currentNow + Math.min(localTtlMs, STALE_L1_CAP_MS) });
          bound(local);
        }
        return parsed.v;
      }
      const value = isStaleEnvelope<T>(parsed) ? parsed.v : parsed;
      if (localTtlMs > 0) {
        local.set(fullKey, { value, expiresAt: Date.now() + localTtlMs });
        bound(local);
      }
      return value;
    }
  } else {
    const hit = local.get(fullKey);
    if (hit && hit.expiresAt > now) return hit.value as T;
    generation = `local:${localGeneration(fullKey)}`;
    if (hit && staleSeconds > 0 && hit.staleUntil && hit.staleUntil > now) {
      triggerBackgroundRefresh(fullKey, generationKey, generation, ttlSeconds, staleSeconds, localTtlMs, loader);
      return hit.value as T;
    }
    local.delete(fullKey);
  }
  const existing = inFlight.get(fullKey);
  if (existing?.generation === generation) return existing.promise as Promise<T>;
  if (!existing && inFlight.size >= MAX_LOCAL_ENTRIES) return loader();
  const promise = Promise.resolve().then(loader).then(async value => {
    const publishedAt = Date.now();
    const freshUntil = publishedAt + ttlSeconds * 1000;
    if (client) {
      const serialized = staleSeconds > 0
        ? JSON.stringify({ __swr: 1, v: value, freshUntil } satisfies StaleEnvelope<T>)
        : JSON.stringify(value);
      const published = await evalCommandScript('query-cache-publish-v2', publish,
        [fullKey, generationKey], [generation.slice(6), serialized, String(totalTtl), String(fenceTtl)]);
      if (published !== null && localTtlMs > 0) {
        local.set(fullKey, { value, expiresAt: Math.min(publishedAt + localTtlMs, freshUntil) });
        bound(local);
      }
    } else if (generations.get(fullKey)?.version === generation.slice(6) && generations.get(fullKey)!.expiresAt > publishedAt) {
      local.set(fullKey, {
        value,
        expiresAt: freshUntil,
        ...(staleSeconds > 0 ? { staleUntil: publishedAt + totalTtl * 1000 } : {}),
      });
      bound(local);
    }
    return value;
  }).finally(() => {
    if (inFlight.get(fullKey)?.promise === promise) inFlight.delete(fullKey);
  });
  inFlight.set(fullKey, { generation, promise });
  return promise;
}

export async function invalidateCacheAt(...fullKeys: string[]): Promise<void> {
  const client = redis();
  await Promise.all(fullKeys.map(fullKey => {
    const version = randomUUID();
    local.delete(fullKey); generations.delete(fullKey);
    if (!client) {
      generations.set(fullKey, { version, expiresAt: Date.now() + CACHE_GENERATION_TTL_SECONDS * 1000 }); bound(generations);
    }
    return client ? evalCommandScript('query-cache-invalidate-v2', invalidate,
      [fullKey, `${fullKey}:generation`], [version, String(CACHE_GENERATION_TTL_SECONDS)]) : undefined;
  }));
}

export async function invalidateCached(...keys: string[]): Promise<void> {
  await invalidateCacheAt(...keys.map(key => redisKey(`cache:${key}`)));
}

let cleanupCursor = '0';
/** Bounded legacy metadata cleanup; no game/identity-state keys are scanned. */
export async function expireLegacyCacheGenerations(): Promise<void> {
  const now = Date.now();
  for (const [key, entry] of local) if (Math.max(entry.expiresAt, entry.staleUntil ?? 0) <= now) local.delete(key);
  for (const [key, entry] of generations) if (entry.expiresAt <= now) generations.delete(key);
  const client = redis();
  if (!client) return;
  const page = await client.scan(cleanupCursor, { MATCH: redisKey('cache:*:generation'), COUNT: 100 });
  cleanupCursor = String(page.cursor);
  if (page.keys.length > 0) {
    await evalCommandScript(
      'query-cache-expire-legacy-generations',
      `local count = 0
for _, key in ipairs(KEYS) do
  if redis.call('TTL', key) == -1 then
    count = count + redis.call('EXPIRE', key, ARGV[1])
  end
end
return count`,
      page.keys,
      [String(CACHE_GENERATION_TTL_SECONDS)]
    );
  }
}
