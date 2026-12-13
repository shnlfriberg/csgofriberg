import { RESOURCE_VERSION } from '../resourceVersion';

const CHUNK_RELOAD_GUARD_PREFIX = 'friberg:chunk-reload:';

const CHUNK_ERROR_PATTERNS = [
  /Failed to fetch dynamically imported module/i,
  /Importing a module script failed/i,
  /Loading chunk [\w-]+ failed/i,
  /error loading dynamically imported module/i,
  /ChunkLoadError/i,
];

function extractErrorText(error: unknown): string {
  if (typeof error === 'string') return error;
  if (!error || typeof error !== 'object') return '';
  const record = error as { name?: unknown; message?: unknown; cause?: unknown };
  const parts: string[] = [];
  if (typeof record.name === 'string') parts.push(record.name);
  if (typeof record.message === 'string') parts.push(record.message);
  if (record.cause) parts.push(extractErrorText(record.cause));
  return parts.join(' ');
}

export function isChunkLoadError(error: unknown): boolean {
  const text = extractErrorText(error);
  if (!text) return false;
  return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

function reloadGuardKey(): string {
  const version = typeof RESOURCE_VERSION === 'string' && RESOURCE_VERSION.trim()
    ? RESOURCE_VERSION.trim()
    : 'unknown';
  const pathname = typeof window !== 'undefined' ? window.location.pathname : '';
  return `${CHUNK_RELOAD_GUARD_PREFIX}${version}:${pathname}`;
}

/**
 * Triggers a single guarded reload to recover from stale hashed chunk 404s after a deploy.
 * Returns true if a reload was initiated, false if this session already attempted recovery
 * or storage is unavailable (preventing infinite reload loops).
 */
export function tryRecoverFromChunkError(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const key = reloadGuardKey();
    if (window.sessionStorage.getItem(key) === '1') return false;
    window.sessionStorage.setItem(key, '1');
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}
