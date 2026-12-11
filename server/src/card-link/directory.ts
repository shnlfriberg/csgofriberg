import type { CardPlayer, Variant } from '@friberg/card-link-core';
import { db } from '../db/knex';
import { playerIdentities } from '../services/playerIdentities';

/** One small query when opening a limited game/replay, never on card commands.
 * Enrich a copy: frozen graph data and historical game rules remain untouched. */
export async function cardDirectory(players: CardPlayer[], variant: Variant): Promise<CardPlayer[]> {
  if (variant !== 'limited') return players;
  const identity = await playerIdentities(db);
  return players.map(player => ({ ...player, majorChampion: identity.champions.has(identity.canonical(player.id) ?? -1) }));
}
