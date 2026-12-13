export interface ByteLruCacheOptions {
  maxEntries: number;
  maxBytes: number;
  negativeTtlMs?: number;
}

export interface ByteLruCacheStats {
  entries: number;
  bytes: number;
  missingEntries: number;
  maxEntries: number;
  maxBytes: number;
}

export interface ByteLruCache {
  get(key: string): Buffer | undefined;
  set(key: string, value: Buffer): void;
  hasMissing(key: string): boolean;
  markMissing(key: string, ttlMs?: number): void;
  clear(): void;
  stats(): ByteLruCacheStats;
}

export function createByteLruCache({
  maxEntries,
  maxBytes,
  negativeTtlMs = 0,
}: ByteLruCacheOptions): ByteLruCache {
  const entries = new Map<string, Buffer>();
  const missing = new Map<string, number>();
  let totalBytes = 0;

  return {
    get(key: string): Buffer | undefined {
      const hit = entries.get(key);
      if (!hit) return undefined;
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    },

    set(key: string, value: Buffer): void {
      missing.delete(key);
      if (value.byteLength > maxBytes) return;
      const prev = entries.get(key);
      if (prev) {
        entries.delete(key);
        totalBytes -= prev.byteLength;
      }
      entries.set(key, value);
      totalBytes += value.byteLength;
      while (entries.size > maxEntries || totalBytes > maxBytes) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = entries.get(oldestKey)!;
        entries.delete(oldestKey);
        totalBytes -= oldest.byteLength;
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
