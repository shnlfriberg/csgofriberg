import type { Knex } from 'knex';
import { createHash } from 'crypto';
import { performance } from 'node:perf_hooks';
import { withUpdateLock } from './dialect';
import { db } from './knex';

export interface TransactionObserver {
  onDuration?(ms: number): void;
  onRetry?(): void;
}

let observer: TransactionObserver | null = null;

export function setTransactionObserver(next: TransactionObserver | null): void {
  observer = next;
}

export const fingerprintJson = (payload: string) => createHash('sha256').update(payload).digest('hex');
export const fingerprint = (value: unknown) => fingerprintJson(JSON.stringify(value));

const commitHooks = new WeakMap<Knex.Transaction, Array<() => unknown>>();

/**
 * Run `hook` only after the surrounding transaction commits (room-kernel
 * occupancy release, deadline scheduling, settlement wake-ups). A retried or
 * rolled-back attempt discards its hooks.
 */
export function onCommit(trx: Knex.Transaction, hook: () => unknown): void {
  const hooks = commitHooks.get(trx);
  if (hooks) hooks.push(hook);
  else {
    void (trx as unknown as { executionPromise?: Promise<unknown> }).executionPromise
      ?.then(hook)
      .catch((error) => console.error('[db:commit-hook]', error));
  }
}

/** Run `hook` when this transaction attempt rolls back (undo external claims). */
export function onRollback(trx: Knex.Transaction, hook: () => unknown): void {
  void (trx as unknown as { executionPromise?: Promise<unknown> }).executionPromise?.catch(() =>
    Promise.resolve()
      .then(hook)
      .catch((error) => console.error('[db:rollback-hook]', error)),
  );
}

// SQLite upgrades deferred transactions conservatively; retries rerun deterministic commands.
export async function transaction<T>(
  fn: (trx: Knex.Transaction) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      let hooks: Array<() => unknown> = [];
      const began = performance.now();
      let result: T;
      try {
        result = await db.transaction((trx) => {
          hooks = [];
          commitHooks.set(trx, hooks);
          return fn(trx);
        });
      } finally {
        observer?.onDuration?.(performance.now() - began);
      }
      for (const hook of hooks) {
        try {
          await hook();
        } catch (error) {
          console.error('[db:commit-hook]', error);
        }
      }
      return result;
    } catch (e) {
      const code = String((e as { code?: string }).code ?? '');
      // Node's SQLite shim exposes numeric extended result codes (e.g. 517
      // SQLITE_BUSY_SNAPSHOT), whereas better-sqlite3 exposes string codes.
      const sqlitePrimary = Number((e as { errcode?: number }).errcode) & 0xff;
      const sqliteBusy = code === 'ERR_SQLITE_ERROR' && [5, 6].includes(sqlitePrimary);
      if (
        attempt >= 5 ||
        (!sqliteBusy &&
          !['SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT', 'SQLITE_LOCKED', '40001', '40P01'].includes(
            code,
          ))
      ) {
        throw e;
      }
      observer?.onRetry?.();
      await new Promise((r) => setTimeout(r, 10 * (attempt + 1)));
    }
  }
}

export async function lockRow(
  trx: Knex.Transaction,
  table: string,
  where: Record<string, unknown>,
) {
  const query = withUpdateLock(trx, trx(table).where(where));
  return query.first();
}
