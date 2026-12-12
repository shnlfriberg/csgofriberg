import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '../db/knex';
import type { ReplayRecord, GameState } from './types';

/**
 * Optional per-flush memo: a multiplayer result writes one record per seat and
 * every record embeds the same room results, participants and maps. Reusing the
 * packed objects and skipping already inserted snapshot rows turns the flush
 * from O(seats²) into O(seats) without changing a single stored byte.
 */
export interface ReplayEncodeMemo {
  packed: WeakMap<object, unknown>;
  snapshots: WeakMap<object, { $locationSnapshot: string }>;
  inserted: Set<string>;
}

export function createReplayEncodeMemo(): ReplayEncodeMemo {
  return { packed: new WeakMap(), snapshots: new WeakMap(), inserted: new Set() };
}

// Content addressed immutable snapshots retain the exact map used for scoring.
// Old JSON records stay untouched and continue to decode as before.
export async function encodeReplay(record: ReplayRecord | GameState, connection: Knex = db, memo?: ReplayEncodeMemo): Promise<string> {
  const snapshots = new Map<string, string>();
  const snapshot = async (value: unknown, identity?: object) => {
    const cached = identity && memo?.snapshots.get(identity);
    if (cached) return cached;
    const payload = JSON.stringify(value);
    const hash = createHash('sha256').update(payload).digest('hex');
    if (!memo?.inserted.has(hash)) snapshots.set(hash, payload);
    const reference = { $locationSnapshot: hash };
    if (identity && memo) memo.snapshots.set(identity, reference);
    return reference;
  };
  const pack = async (value: any): Promise<any> => {
    if (!value || typeof value !== 'object') return value;
    if (memo?.packed.has(value)) return memo.packed.get(value);
    let packed: any;
    if (Array.isArray(value)) packed = await Promise.all(value.map(pack));
    else if (value.calibration && value.floors && value.bounds) packed = await snapshot(value, value);
    else {
      const entries = [];
      for (const [key, item] of Object.entries(value)) entries.push([key, await pack(item)]);
      packed = Object.fromEntries(entries);
    }
    // The top-level record is mutated below and is never shared.
    if (memo && value !== record) memo.packed.set(value, packed);
    return packed;
  };
  const packed = await pack(record);
  if (packed.game) delete packed.game.results;
  for (const key of ['roomResults', 'participants']) {
    const original = (record as any)[key];
    if (packed[key]) packed[key] = await snapshot(packed[key], original && typeof original === 'object' ? original : undefined);
  }
  const rows = [...snapshots].map(([hash, payload]) => ({ hash, payload }));
  for (let i = 0; i < rows.length; i += 100) await connection('location_replay_snapshots').insert(rows.slice(i, i + 100)).onConflict('hash').ignore();
  if (memo) for (const row of rows) memo.inserted.add(row.hash);
  return JSON.stringify({ ...packed, storageVersion: 2 });
}

export async function decodeProgress(payload: string, connection: Knex = db): Promise<GameState> {
  return await decodeReplay(payload, connection) as unknown as GameState;
}

const MAX_SNAPSHOT_CACHE_ENTRIES = 256;
const MAX_SNAPSHOT_CACHE_BYTES = 16 * 1024 * 1024;
const CONTENT_HASH = /^[a-f0-9]{64}$/;
const snapshotCache = new Map<string, { value: any; bytes: number }>();
let snapshotCacheBytes = 0;

function getSnapshotCache(hash: string): any | undefined {
  const entry = snapshotCache.get(hash);
  if (!entry) return undefined;
  snapshotCache.delete(hash);
  snapshotCache.set(hash, entry);
  return entry.value;
}

function setSnapshotCache(hash: string, val: any, rawPayload: string): void {
  if (!CONTENT_HASH.test(hash)) return;
  const bytes = Buffer.byteLength(rawPayload, 'utf8');
  if (bytes > MAX_SNAPSHOT_CACHE_BYTES) return;
  const existing = snapshotCache.get(hash);
  if (existing) {
    snapshotCacheBytes -= existing.bytes;
    snapshotCache.delete(hash);
  }
  snapshotCache.set(hash, { value: val, bytes });
  snapshotCacheBytes += bytes;
  while (
    snapshotCache.size > MAX_SNAPSHOT_CACHE_ENTRIES ||
    snapshotCacheBytes > MAX_SNAPSHOT_CACHE_BYTES
  ) {
    const oldestKey = snapshotCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = snapshotCache.get(oldestKey);
    snapshotCache.delete(oldestKey);
    if (oldest) snapshotCacheBytes -= oldest.bytes;
  }
}

export async function decodeReplay(payload: string, connection: Knex = db): Promise<ReplayRecord> {
  const record = JSON.parse(payload);
  if (record.storageVersion !== 2) return record;
  const snapshots = new Map<string, any>();
  const references = (value: any, found: Set<string>) => {
    if (!value || typeof value !== 'object') return;
    if (typeof value.$locationSnapshot === 'string') { found.add(value.$locationSnapshot); return; }
    for (const item of Object.values(value)) references(item, found);
  };
  let pending = new Set<string>();
  references(record, pending);
  // Load each reference layer in bounded batches, including nested snapshots.
  while (pending.size) {
    const uncached: string[] = [];
    for (const hash of pending) {
      const hit = getSnapshotCache(hash);
      if (hit !== undefined) {
        snapshots.set(hash, hit);
        references(hit, pending);
      } else {
        uncached.push(hash);
      }
    }
    for (const hash of snapshots.keys()) pending.delete(hash);
    if (!uncached.length) break;
    const nextPending = new Set<string>();
    for (let i = 0; i < uncached.length; i += 100) {
      const batch = uncached.slice(i, i + 100);
      const rows = await connection('location_replay_snapshots').whereIn('hash', batch).select('hash', 'payload');
      for (const row of rows) {
        const parsed = JSON.parse(row.payload);
        setSnapshotCache(row.hash, parsed, row.payload);
        snapshots.set(row.hash, parsed);
      }
      for (const hash of batch) {
        if (!snapshots.has(hash)) throw new Error(`LOCATION_REPLAY_SNAPSHOT_MISSING:${hash}`);
        references(snapshots.get(hash), nextPending);
      }
    }
    for (const hash of snapshots.keys()) nextPending.delete(hash);
    pending = nextPending;
  }
  const cache = new Map<string, any>();
  const unpack = (value: any, path = new Set<string>()): any => {
    if (!value || typeof value !== 'object') return value;
    if (typeof value.$locationSnapshot === 'string') {
      const hash = value.$locationSnapshot;
      if (path.has(hash)) throw new Error(`LOCATION_REPLAY_SNAPSHOT_CYCLE:${hash}`);
      if (!cache.has(hash)) cache.set(hash, unpack(snapshots.get(hash), new Set([...path, hash])));
      return cache.get(hash);
    }
    if (Array.isArray(value)) return value.map(item => unpack(item, path));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unpack(item, path)]));
  };
  const result = await unpack(record);
  delete result.storageVersion;
  if (result.game) result.game.results = result.results;
  return result;
}
