import type { CardPlayer, Variant } from '@friberg/card-link-core';
import { db } from '../../../server/src/db/knex';
import { playerIdentities } from '../../../server/src/services/playerIdentities';
import { loadGraph } from './graphs';

/** One small query when opening a limited game/replay, never on card commands.
 * Enrich a copy: frozen graph data and historical game rules remain untouched. */
export async function cardDirectory(players: CardPlayer[], variant: Variant): Promise<CardPlayer[]> {
  if (variant !== 'limited') return players;
  const identity = await playerIdentities(db);
  return players.map(player => ({ ...player, majorChampion: identity.champions.has(identity.canonical(player.id) ?? -1) }));
}

const MAX_DIRECTORY_CACHE_ENTRIES = 16;
const DIRECTORY_CACHE_TTL_MS = 60_000;

type DirectoryEntry = {
  readonly body: string;
  readonly data: { version: string; players: CardPlayer[] };
  expiresAt: number;
};

const directoryCache = new Map<string, DirectoryEntry>();

export async function cachedCardDirectory(graphVersion: string, variant: Variant) {
  const cacheKey = `${graphVersion}:${variant}`;
  const now = Date.now();
  let entry = directoryCache.get(cacheKey);
  if (entry && entry.expiresAt > now) {
    directoryCache.delete(cacheKey);
    directoryCache.set(cacheKey, entry);
    return entry;
  }
  const g = await loadGraph(graphVersion);
  const data = { version: g.data.version, players: await cardDirectory(g.data.players, variant) };
  let serialized: string | null = null;
  entry = {
    data,
    get body() {
      if (serialized === null) serialized = JSON.stringify(data);
      return serialized;
    },
    expiresAt: Date.now() + DIRECTORY_CACHE_TTL_MS,
  };
  directoryCache.delete(cacheKey);
  directoryCache.set(cacheKey, entry);
  while (directoryCache.size > MAX_DIRECTORY_CACHE_ENTRIES) {
    directoryCache.delete(directoryCache.keys().next().value!);
  }
  return entry;
}
