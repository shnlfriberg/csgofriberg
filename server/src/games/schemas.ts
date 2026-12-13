import type { Knex } from 'knex';
import { ensureLocationSchema, LOCATION_REQUIRED_COLUMNS } from '../location/schema';
import { ensureCardSchema, CARD_REQUIRED_COLUMNS } from '../card-link/schema';
import { ensureTimelineSchema, TIMELINE_COLUMNS } from '../timeline-sort/schema';
import { ensureGridSchema, GRID_COLUMNS } from '../grid/schema';
import { ensureChainSchema, CHAIN_COLUMNS } from '../cs-chain/schema';
import { ensureNewsSchema, NEWS_REQUIRED_COLUMNS } from '../timeline-news/schema';

export interface GameModuleSchema {
  ensure: (k: Knex) => Promise<void>;
  requiredColumns?: Record<string, string[]>;
}

/**
 * Lightweight schema registry for registered game modules.
 * Kept separate from `games/registry.ts` so DB migration/readiness scripts and
 * tests can call `ensureSchema` / `assertDatabaseReady` without importing HTTP
 * routers, Socket.IO handlers, Redis, or native image processors.
 */
export const GAME_SCHEMAS = {
  location: { ensure: ensureLocationSchema, requiredColumns: LOCATION_REQUIRED_COLUMNS },
  'card-link': { ensure: ensureCardSchema, requiredColumns: CARD_REQUIRED_COLUMNS },
  'timeline-sort': { ensure: ensureTimelineSchema, requiredColumns: TIMELINE_COLUMNS },
  grid: { ensure: ensureGridSchema, requiredColumns: GRID_COLUMNS },
  'cs-chain': { ensure: ensureChainSchema, requiredColumns: CHAIN_COLUMNS },
  'timeline-news': { ensure: ensureNewsSchema, requiredColumns: NEWS_REQUIRED_COLUMNS },
} as const satisfies Record<string, GameModuleSchema>;

export const GAME_SCHEMA_LIST: readonly GameModuleSchema[] = Object.values(GAME_SCHEMAS);

export const GAME_REQUIRED_COLUMNS: Record<string, string[]> = Object.assign(
  {},
  ...GAME_SCHEMA_LIST.map((schema) => schema.requiredColumns ?? {}),
);
