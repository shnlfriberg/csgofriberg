import type { Knex } from 'knex';

/** True when the given Knex instance or transaction targets PostgreSQL. */
export function isPg(k: Knex | Knex.Transaction): boolean {
  return k.client?.config?.client === 'pg';
}

/** Apply `FOR SHARE` row locking on PostgreSQL (no-op on SQLite). */
export function withShareLock<T extends Knex.QueryBuilder>(
  k: Knex | Knex.Transaction,
  q: T,
  ...tableNames: string[]
): T {
  if (!isPg(k)) return q;
  return (tableNames.length ? q.forShare(...tableNames) : q.forShare()) as T;
}

/** Apply `FOR UPDATE` (and optionally `SKIP LOCKED`) row locking on PostgreSQL (no-op on SQLite). */
export function withUpdateLock<T extends Knex.QueryBuilder>(
  k: Knex | Knex.Transaction,
  q: T,
  options?: { skipLocked?: boolean }
): T {
  if (!isPg(k)) return q;
  const locked = q.forUpdate();
  return (options?.skipLocked ? locked.skipLocked() : locked) as T;
}

export type JsonCastType = 'integer' | 'double precision' | 'bigint' | 'boolean' | 'text';

const SAFE_JSON_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Build a dialect-aware SQL expression that extracts a top-level JSON field as text
 * (or cast to a target SQL type on PostgreSQL).
 */
export function jsonTextExpr(
  k: Knex | Knex.Transaction,
  col: string,
  path: string,
  cast?: JsonCastType
): string {
  if (!SAFE_JSON_KEY.test(path)) {
    throw new Error(`Unsafe JSON path segment: ${path}`);
  }
  if (isPg(k)) {
    const base = `${col}::jsonb ->> '${path}'`;
    return cast ? `cast(${base} as ${cast})` : base;
  }
  return `json_extract(${col}, '$.${path}')`;
}

/** Returns `' concurrently'` for PostgreSQL index DDL, or `''` for SQLite. */
export function indexConcurrently(k: Knex | Knex.Transaction): string {
  return isPg(k) ? ' concurrently' : '';
}
