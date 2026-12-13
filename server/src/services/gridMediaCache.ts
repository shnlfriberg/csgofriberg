import { createByteLruCache } from './byteLruCache';

const cache = createByteLruCache({
  maxEntries: 1000,
  maxBytes: 16 * 1024 * 1024,
});

export function getGridMedia(hash: string): Buffer | undefined {
  return cache.get(hash);
}

export function setGridMedia(hash: string, bytes: Buffer): void {
  cache.set(hash, bytes);
}
