import type { Knex } from 'knex';
import { db } from '../../../server/src/db/knex';
import { HttpError } from '../../../server/src/middleware/common';
import { readEdition, type FrozenRoster } from './catalog';

const CATALOG_VERSION_TTL_MS = 5000;
let cachedVersion: { version: string | null; expiresAt: number } | undefined;

export async function readCatalogVersion(k: Knex = db): Promise<string | null> {
  if (k === db && cachedVersion && cachedVersion.expiresAt > Date.now()) {
    return cachedVersion.version;
  }
  const row = await k('grid_catalog').where({ id: 1 }).first('version');
  const version = (row?.version as string | null | undefined) ?? null;
  if (k === db) {
    cachedVersion = { version, expiresAt: Date.now() + CATALOG_VERSION_TTL_MS };
  }
  return version;
}

export function invalidateCatalogVersion(): void {
  cachedVersion = undefined;
  current = undefined;
  serializedLists.clear();
}

// Retain only public picker fields from immutable snapshots. The clue evidence can be large.
const snapshots = new Map<string, Map<number, FrozenRoster['people'][number]>>();
const rosterPlayerIds = new Map<string, Set<number>>();
const MAX_SERIALIZED_LISTS = 8;

export interface GridPlayerListEntry {
  id: number;
  nickname: string;
  hasPhoto: boolean;
}

export interface GridPlayerListResult {
  version: string;
  players: GridPlayerListEntry[];
  body: Buffer;
}

const serializedLists = new Map<string, GridPlayerListResult>();

function touch<K, V>(map: Map<K, V>, key: K, value: V, max: number): V {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value!);
  return value;
}

async function snapshot(hash: string) {
  const hit = snapshots.get(hash);
  if (hit) return touch(snapshots, hash, hit, 8);
  const row = await db('grid_rosters').where({ hash }).first('payload');
  if (!row) throw new HttpError(404, 'NOT_FOUND');
  const roster: FrozenRoster = JSON.parse(row.payload);
  const players = new Map(roster.people.map(p => [p.id, p]));
  touch(rosterPlayerIds, hash, new Set(roster.people.map(p => p.id)), 64);
  return touch(snapshots, hash, players, 8);
}

export async function hasRosterPlayer(k: Knex, hash: string, playerId: number): Promise<boolean> {
  const hit = rosterPlayerIds.get(hash);
  if (hit) {
    touch(rosterPlayerIds, hash, hit, 64);
    return hit.has(playerId);
  }
  const snap = snapshots.get(hash);
  if (snap) {
    const ids = new Set(snap.keys());
    touch(rosterPlayerIds, hash, ids, 64);
    return ids.has(playerId);
  }
  const row = await k('grid_rosters').where({ hash }).first('payload');
  if (!row) throw new HttpError(404, 'GAME_NOT_FOUND');
  const roster: FrozenRoster = JSON.parse(row.payload);
  const ids = new Set(roster.people.map(p => p.id));
  touch(rosterPlayerIds, hash, ids, 64);
  return ids.has(playerId);
}

let current: { version: string | null; photos: Map<number, string> } | undefined;
async function publishedPhotos() {
  const version = await readCatalogVersion();
  if (current && current.version === version) return current;
  const edition = await readEdition(db, version);
  const photos = new Map<number, string>();
  for (const p of edition.players) if (p.portrait) photos.set(p.id, p.portrait);
  current = { version, photos };
  return current;
}

export async function gridPlayerList(hash: string): Promise<GridPlayerListResult> {
  const latest = await publishedPhotos();
  const version = hash + '-' + (latest.version ?? '0');
  const hit = serializedLists.get(version);
  if (hit) return touch(serializedLists, version, hit, MAX_SERIALIZED_LISTS);
  const playersMap = await snapshot(hash);
  const players = Array.from(playersMap.values(), (p) => ({
    id: p.id,
    nickname: p.nickname,
    hasPhoto: Boolean(p.portrait || latest.photos.has(p.id)),
  }));
  const body = Buffer.from(JSON.stringify({ version, players }));
  return touch(serializedLists, version, { version, players, body }, MAX_SERIALIZED_LISTS);
}

export async function playerPhoto(id: number, hash?: string) {
  if (hash) {
    const player = (await snapshot(hash)).get(id);
    if (!player) throw new HttpError(404, 'NOT_FOUND');
    if (player.portrait) return player.portrait;
  }
  const photo = (await publishedPhotos()).photos.get(id);
  if (!photo) throw new HttpError(404, 'NOT_FOUND');
  return photo;
}
