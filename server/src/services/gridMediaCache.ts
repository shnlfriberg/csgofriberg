const MAX_ENTRIES = 1000;
const MAX_BYTES = 16 * 1024 * 1024;

const cache = new Map<string, Buffer>();
let totalBytes = 0;

export function getGridMedia(hash: string): Buffer | undefined {
  const hit = cache.get(hash);
  if (!hit) return undefined;
  cache.delete(hash);
  cache.set(hash, hit);
  return hit;
}

export function setGridMedia(hash: string, bytes: Buffer): void {
  if (bytes.byteLength > MAX_BYTES) return;
  const prev = cache.get(hash);
  if (prev) {
    cache.delete(hash);
    totalBytes -= prev.byteLength;
  }
  cache.set(hash, bytes);
  totalBytes += bytes.byteLength;
  while (cache.size > MAX_ENTRIES || totalBytes > MAX_BYTES) {
    const oldestKey = cache.keys().next().value!;
    const oldest = cache.get(oldestKey)!;
    cache.delete(oldestKey);
    totalBytes -= oldest.byteLength;
  }
}
