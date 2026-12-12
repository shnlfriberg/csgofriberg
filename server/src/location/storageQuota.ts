import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config';
import { redis, redisKey } from '../redis';
import { HttpError } from '../middleware/common';

const configured = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
};
export const storageLimits = {
  assets: configured('LOCATION_ASSET_MAX_BYTES', 20 * 1024 ** 3),
  stages: configured('LOCATION_STAGE_MAX_BYTES', 8 * 1024 ** 3),
  ownerStages: configured('LOCATION_OWNER_STAGE_MAX_BYTES', 4 * 1024 ** 3),
  hourlyInput: configured('LOCATION_UPLOAD_HOURLY_BYTES', 128 * 1024 ** 2),
  minimumFree: configured('LOCATION_UPLOAD_MIN_FREE_BYTES', 256 * 1024 ** 2),
};
const local = new Map<string, { bytes: number; until: number }>();
const DIRECTORY_BYTES_TTL_MS = 60_000;
const MAX_DIRECTORY_CACHE = 64;
const directoryCache = new Map<string, { bytes: number; expiresAt: number }>();

function directoryCacheKey(directory: string, recursive: boolean): string {
  return `${recursive ? 'r' : 'f'}:${path.resolve(directory)}`;
}

export function recordDirectoryBytesDelta(directory: string, delta: number, recursive = false): void {
  const key = directoryCacheKey(directory, recursive);
  const entry = directoryCache.get(key);
  if (!entry) return;
  if (entry.expiresAt <= Date.now()) {
    directoryCache.delete(key);
    return;
  }
  entry.bytes = Math.max(0, entry.bytes + delta);
}

export function invalidateDirectoryBytesCache(directory?: string): void {
  if (!directory) {
    directoryCache.clear();
    return;
  }
  const resolved = path.resolve(directory);
  directoryCache.delete(`f:${resolved}`);
  directoryCache.delete(`r:${resolved}`);
}

export async function directoryBytes(directory: string, recursive = false): Promise<number> {
  let total = 0;
  let entries;
  try { entries = await fs.opendir(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error; }
  for await (const entry of entries) {
    const filename = path.join(directory, entry.name);
    if (entry.isFile()) total += (await fs.stat(filename)).size;
    else if (recursive && entry.isDirectory()) total += await directoryBytes(filename, true);
  }
  return total;
}

async function cachedDirectoryBytes(directory: string, recursive: boolean): Promise<{ bytes: number; fromCache: boolean }> {
  const key = directoryCacheKey(directory, recursive);
  const now = Date.now();
  const hit = directoryCache.get(key);
  if (hit && hit.expiresAt > now) return { bytes: hit.bytes, fromCache: true };
  const bytes = await directoryBytes(directory, recursive);
  if (!directoryCache.has(key) && directoryCache.size >= MAX_DIRECTORY_CACHE) {
    directoryCache.delete(directoryCache.keys().next().value!);
  }
  directoryCache.set(key, { bytes, expiresAt: now + DIRECTORY_BYTES_TTL_MS });
  return { bytes, fromCache: false };
}

/** Caller holds the shared storage/staging lease across checking and writes. */
export async function assertStorageRoom(directory: string, incoming: number, limit: number, recursive = false): Promise<void> {
  await fs.mkdir(directory, { recursive: true });
  const [{ bytes: used, fromCache }, stat] = await Promise.all([
    cachedDirectoryBytes(directory, recursive),
    fs.statfs(directory),
  ]);
  if (stat.bavail * stat.bsize < incoming + storageLimits.minimumFree) {
    throw new HttpError(429, 'LOCATION_STORAGE_LIMIT');
  }
  if (used + incoming > limit) {
    if (fromCache) {
      // Re-verify from disk before rejecting in case files were externally removed.
      invalidateDirectoryBytesCache(directory);
      const fresh = await directoryBytes(directory, recursive);
      directoryCache.set(directoryCacheKey(directory, recursive), {
        bytes: fresh,
        expiresAt: Date.now() + DIRECTORY_BYTES_TTL_MS,
      });
      if (fresh + incoming <= limit) return;
    }
    throw new HttpError(429, 'LOCATION_STORAGE_LIMIT');
  }
}

/** Charge raw input before decoding. Failed image work also consumes this budget. */
export async function chargeImageInput(owner: string, bytes: number): Promise<void> {
  const client = redis();
  if (client) {
    const allowed = await client.eval(`local used = tonumber(redis.call('GET', KEYS[1]) or 0)
      if used + tonumber(ARGV[1]) > tonumber(ARGV[2]) then return 0 end
      redis.call('INCRBY', KEYS[1], ARGV[1])
      if used == 0 then redis.call('EXPIRE', KEYS[1], 3600) end
      return 1`, { keys: [redisKey(`location:upload-bytes:${owner}`)], arguments: [String(bytes), String(storageLimits.hourlyInput)] });
    if (Number(allowed) !== 1) throw new HttpError(429, 'LOCATION_UPLOAD_LIMIT');
    return;
  }
  if (config.redisRequired) throw new Error('REDIS_UNAVAILABLE');
  const now = Date.now();
  if (local.size >= 10_000) for (const [key, item] of local) if (item.until <= now) local.delete(key);
  const previous = local.get(owner);
  const item = previous && previous.until > now ? previous : { bytes: 0, until: now + 3600_000 };
  if ((!previous && local.size >= 10_000) || item.bytes + bytes > storageLimits.hourlyInput)
    throw new HttpError(429, 'LOCATION_UPLOAD_LIMIT');
  item.bytes += bytes; local.set(owner, item);
}
