import knex from 'knex';
import { afterEach, describe, expect, it } from 'vitest';
import { indexConcurrently, isPg, jsonTextExpr, withShareLock, withUpdateLock } from '../../src/db/dialect';
import { ensureSchema } from '../../src/db/schema';
import { GAME_MODULES } from '../../src/games/registry';
import { ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS } from '../../src/games/soloDefinitions';
import { pruneExpiredAuthTokens } from '../../src/services/authTokenCleanup';
import { createByteLruCache } from '../../src/services/byteLruCache';
import { SOLO_GAME_VARIANT_DEFINITIONS } from '../../src/services/gameModes';

const instances: ReturnType<typeof knex>[] = [];

afterEach(async () => {
  await Promise.all(instances.splice(0).map((instance) => instance.destroy()));
});

function createMemoryDb() {
  const instance = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
  });
  instances.push(instance);
  return instance;
}

describe('T05 backend architecture primitives', () => {
  it('centralizes dialect helpers for SQLite and PostgreSQL', () => {
    const sqlite = createMemoryDb();
    const pgMock = { client: { config: { client: 'pg' } } } as unknown as ReturnType<typeof knex>;

    expect(isPg(sqlite)).toBe(false);
    expect(isPg(pgMock)).toBe(true);
    expect(indexConcurrently(sqlite)).toBe('');
    expect(indexConcurrently(pgMock)).toBe(' concurrently');
    expect(jsonTextExpr(sqlite, 'payload', 'version', 'integer')).toBe("json_extract(payload, '$.version')");
    expect(jsonTextExpr(pgMock, 'payload', 'version', 'integer')).toBe("cast(payload::jsonb ->> 'version' as integer)");
    expect(jsonTextExpr(pgMock, 'payload', 'world')).toBe("payload::jsonb ->> 'world'");
    expect(() => jsonTextExpr(pgMock, 'payload', "bad';--")).toThrow();

    const q = sqlite('users').select('id');
    expect(withShareLock(sqlite, q)).toBe(q);
    expect(withUpdateLock(sqlite, q)).toBe(q);
  });

  it('supports generic objects and explicit byte weights in createByteLruCache<T>', () => {
    const cache = createByteLruCache<{ name: string }>({ maxEntries: 3, maxBytes: 25 });
    cache.set('a', { name: 'alpha' }, 10);
    cache.set('b', { name: 'beta' }, 10);
    expect(cache.get('a')).toEqual({ name: 'alpha' });
    // Adding 'c' (10 bytes) exceeds 25 bytes; 'b' is least recently used and gets evicted.
    cache.set('c', { name: 'gamma' }, 10);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toEqual({ name: 'alpha' });
    expect(cache.get('c')).toEqual({ name: 'gamma' });
    expect(cache.stats()).toMatchObject({ entries: 2, bytes: 20 });
  });

  it('prunes expired email_verifications and password_resets while keeping active rows', async () => {
    const instance = createMemoryDb();
    await ensureSchema(instance);
    const [u1] = await instance('users').insert({ username: 'expired_u', password_hash: 'h', email: 'e1@example.com' }).returning('id');
    const [u2] = await instance('users').insert({ username: 'active_u', password_hash: 'h', email: 'e2@example.com' }).returning('id');
    const past = new Date(Date.now() - 60_000);
    const future = new Date(Date.now() + 60_000);

    await instance('email_verifications').insert([
      { user_id: u1.id, email: 'e1@example.com', token_hash: 'tok-expired', expires_at: past },
      { user_id: u2.id, email: 'e2@example.com', token_hash: 'tok-active', expires_at: future },
    ]);
    await instance('password_resets').insert([
      { user_id: u1.id, email: 'e1@example.com', token_hash: 'pr-expired', token_version: 0, attempts: 0, expires_at: past },
      { user_id: u2.id, email: 'e2@example.com', token_hash: 'pr-active', token_version: 0, attempts: 0, expires_at: future },
    ]);

    const result = await pruneExpiredAuthTokens(instance);
    expect(result).toEqual({ emailVerifications: 1, passwordResets: 1 });
    expect(await instance('email_verifications').pluck('token_hash')).toEqual(['tok-active']);
    expect(await instance('password_resets').pluck('token_hash')).toEqual(['pr-active']);
  });

  it('keeps GAME_MODULES solo definitions in sync with SOLO_GAME_VARIANT_DEFINITIONS', () => {
    const keys = GAME_MODULES.flatMap((mod) => mod.solo ? [mod.solo.variant] : []);
    expect(keys.sort()).toEqual(Object.keys(ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS).sort());
    for (const mod of GAME_MODULES) {
      if (!mod.solo) continue;
      const key = mod.solo.variant;
      expect(mod.solo.definition.key).toBe(key);
      expect(SOLO_GAME_VARIANT_DEFINITIONS[key]).toEqual(mod.solo.definition);
    }
  });
});
