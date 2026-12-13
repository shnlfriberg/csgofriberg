export interface ByteLruCacheOptions<T = Buffer> {
  maxEntries: number;
  maxBytes: number;
  negativeTtlMs?: number;
  sizeOf?: (value: T) => number;
}

export interface ByteLruCacheStats {
  entries: number;
  bytes: number;
  missingEntries: number;
  maxEntries: number;
  maxBytes: number;
}

export interface ByteLruCache<T = Buffer> {
  get(key: string): T | undefined;
  set(key: string, value: T, byteLength?: number): void;
  hasMissing(key: string): boolean;
  markMissing(key: string, ttlMs?: number): void;
  clear(): void;
  stats(): ByteLruCacheStats;
}

function defaultSizeOf(value: unknown): number {
  if (Buffer.isBuffer(value)) return value.byteLength;
  if (value instanceof Uint8Array) return value.byteLength;
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  return 0;
}

export function createByteLruCache<T = Buffer>({
  maxEntries,
  maxBytes,
  negativeTtlMs = 0,
  sizeOf = defaultSizeOf,
}: ByteLruCacheOptions<T>): ByteLruCache<T> {
  const entries = new Map<string, { value: T; bytes: number }>();
  const missing = new Map<string, number>();
  let totalBytes = 0;

  return {
    get(key: string): T | undefined {
      const hit = entries.get(key);
      if (!hit) return undefined;
      entries.delete(key);
      entries.set(key, hit);
      return hit.value;
    },

    set(key: string, value: T, byteLength?: number): void {
      missing.delete(key);
      const bytes = byteLength ?? sizeOf(value);
      if (!Number.isFinite(bytes) || bytes < 0 || bytes > maxBytes) return;
      const prev = entries.get(key);
      if (prev) {
        entries.delete(key);
        totalBytes -= prev.bytes;
      }
      entries.set(key, { value, bytes });
      totalBytes += bytes;
      while (entries.size > maxEntries || totalBytes > maxBytes) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = entries.get(oldestKey)!;
        entries.delete(oldestKey);
        totalBytes -= oldest.bytes;
      }
    },

    hasMissing(key: string): boolean {
      const until = missing.get(key);
      if (until === undefined) return false;
      if (until > Date.now()) return true;
      missing.delete(key);
      return false;
    },

    markMissing(key: string, ttlMs = negativeTtlMs): void {
      if (ttlMs <= 0) return;
      missing.delete(key);
      missing.set(key, Date.now() + ttlMs);
      while (missing.size > maxEntries) {
        const oldestKey = missing.keys().next().value;
        if (oldestKey === undefined) break;
        missing.delete(oldestKey);
      }
    },

    clear(): void {
      entries.clear();
      missing.clear();
      totalBytes = 0;
    },

    stats(): ByteLruCacheStats {
      return {
        entries: entries.size,
        bytes: totalBytes,
        missingEntries: missing.size,
        maxEntries,
        maxBytes,
      };
    },
  };
}
