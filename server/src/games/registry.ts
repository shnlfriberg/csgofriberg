import type { Router } from 'express';
import type { Server } from 'socket.io';
import type { Knex } from 'knex';
import type { z } from 'zod';
import type { PresenceModes } from '@friberg/shared-core';
import type { SoloVariantAdapter } from '../services/soloGames';
import type { CacheMetrics } from '../services/gameMetrics';
import type { GameModuleSchema } from './schemas';
import type { EntertainmentSoloVariant, SoloGameVariantDefinition } from './soloDefinitions';
import { locationModule } from '../../../games/location/server/manifest';
import { cardLinkModule } from '../../../games/card-link/server/manifest';
import { timelineModule, timelineNewsModule } from '../../../games/timeline-sort/server/manifest';
import { gridModule } from '../../../games/grid/server/manifest';
import { chainModule } from '../../../games/cs-chain/server/manifest';

export interface ClaimContext {
  guestKey: string;
  userId: number;
  username: string;
}

export interface PlayerListResult {
  version: string;
  players: unknown[];
  body?: Buffer;
}

export interface PlayerListScope {
  param: string;
  schema: z.ZodTypeAny;
  /** True when the list depends on caller identity (runs optionalAuth, Vary: Cookie, Cache-Control: private). */
  private?: boolean;
  resolve: (k: Knex, value: string, ownerKey: string) => Promise<PlayerListResult>;
}

export interface GameModule {
  id: string;
  cacheMetrics?: () => Record<string, CacheMetrics>;
  schema?: GameModuleSchema;
  routes?: {
    /** Mounted BEFORE global requirePow (e.g. immutable media routes). */
    prePow?: Array<{ path: string; router: Router }>;
    /** Mounted AFTER requirePow and BEFORE generic 64 KiB JSON body gate (e.g. large upload/import routes). */
    preBodyGate?: Array<{
      path: string | string[];
      router?: Router;
      /** Admin large JSON import gate (requireAuth + requireAdmin + bodyLimit). */
      adminImportLimitBytes?: number;
      /** 'post' matches exact POST path(s); default 'use' matches prefix(es). */
      method?: 'use' | 'post';
    }>;
    /** Mounted AFTER generic 64 KiB JSON body gate. */
    public?: Array<{ path: string; router: Router }>;
    admin?: Array<{ path: string; router: Router }>;
    /** Mounted onto `/api/stats` (each router gates on `req.query.variant`). */
    stats?: Router;
  };
  solo?: {
    variant: EntertainmentSoloVariant;
    definition: SoloGameVariantDefinition;
    adapter: SoloVariantAdapter;
  };
  /** Scoped player list provider for `/api/players/list` (e.g. `gridRoster`, `chainGame`). */
  playerListScope?: PlayerListScope;
  /** Unified guest-to-account claim hook returning claimed record count. */
  claim?: (ctx: ClaimContext) => Promise<number>;
  /** Public mode availability flags contributed to `GET /api/runtime-config`. */
  runtimeAvailability?: (k: Knex) => Promise<Record<string, unknown>>;
  /** Per-identity performance summary fields merged into `getPlayerPerformance()`. */
  playerPerformance?: (k: Knex, identityKey: string) => Promise<Record<string, unknown>>;
  /** Pending moderation/review counts merged into `GET /api/admin/counts`. */
  adminPendingCount?: (k: Knex) => Promise<Record<string, number>>;
  /** Live presence ZSET keys to prune in `cleanupPresence()` + mode count reader. */
  presence?: {
    zsetKeys?: () => string[];
    countModes?: (now: number) => Promise<Partial<PresenceModes>>;
  };
  /** Socket.IO namespace/handler setup returning a graceful stop hook. */
  setupSocket?: (io: Server) => () => Promise<void> | void;
  /** Background workers (daily schedulers, expiry sweepers) returning graceful stop hooks. */
  startWorkers?: () => Array<{ name: string; stop: () => Promise<void> | void }>;
}

export const GAME_MODULES: readonly GameModule[] = [
  locationModule,
  cardLinkModule,
  timelineModule,
  gridModule,
  chainModule,
  timelineNewsModule,
];
