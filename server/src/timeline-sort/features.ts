import type { Knex } from 'knex';
import { db } from '../db/knex';
import { HttpError } from '../middleware/common';
export async function availability(k: Knex = db) {
  const row = await k('timeline_catalog').where({ id: 1 }).first('entry_enabled', 'games_enabled');
  return { entry: Boolean(row.entry_enabled), newGames: Boolean(row.games_enabled) };
}
export async function requireNewGames(k: Knex = db) {
  if (!(await availability(k)).newGames) throw new HttpError(409, 'FEATURE_DISABLED');
}
