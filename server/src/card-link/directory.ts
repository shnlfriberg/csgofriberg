import type { CardPlayer, Variant } from '@friberg/card-link-core';
import { db } from '../db/knex';
import { playerIdentities } from '../services/playerIdentities';
import { loadGraph } from './graphs';

/** One small query when opening a limited game/replay, never on card commands.
 * Enrich a copy: frozen graph data and historical game rules remain untouched. */
export async function cardDirectory(players: CardPlayer[], variant: Variant): Promise<CardPlayer[]> {
  if (variant !== 'limited') return players;
  const identity = await playerIdentities(db);
  return players.map(player => ({ ...player, majorChampion: identity.champions.has(identity.canonical(player.id) ?? -1) }));
}

const directoryCache = new Map<string, { body: string; data: { version: string; players: CardPlayer[] }; expiresAt: number }>();

export async function cachedCardDirectory(graphVersion: string, variant: Variant) {
  const cacheKey = `${graphVersion}:${variant}`;
  let entry = directoryCache.get(cacheKey);
  if (!entry || entry.expiresAt <= Date.now()) {
    const g = await loadGraph(graphVersion);
    const data = { version: g.data.version, players: await cardDirectory(g.data.players, variant) };
    entry = { body: JSON.stringify(data), data, expiresAt: Date.now() + 60_000 };
    directoryCache.set(cacheKey, entry);
    if (directoryCache.size > 32) directoryCache.delete(directoryCache.keys().next().value!);
  }
  return entry;
}
