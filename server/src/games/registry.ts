import express, { Router } from 'express';
import type { Server } from 'socket.io';
import type { Knex } from 'knex';
import { z } from 'zod';
import type { PresenceModes } from '@friberg/shared-core';
import { config } from '../config';
import { db } from '../db/knex';
import { redis, redisKey } from '../redis';
import { userNameFromUsername } from '../middleware/auth';
import type { SoloVariantAdapter } from '../services/soloGames';
import { startDailyScheduler } from '../services/dailyScheduler';
import { ensureLocationPresenceIndex, locationPresenceKey } from '../services/locationPresence';
import { startLeasedWorker } from '../rooms/kernel/lease';
import { GAME_SCHEMAS, type GameModuleSchema } from './schemas';
import {
  ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS,
  type EntertainmentSoloVariant,
  type SoloGameVariantDefinition,
} from './soloDefinitions';

import locationRoutes, { adminLocationRoutes, locationStats } from '../location/routes';
import locationSubmissionRoutes from '../location/submissionRoutes';
import { assetDirectory } from '../location/assets';
import { publicSubmissionAssetGuard } from '../location/submissionAssetGuard';
import { locationSoloAdapter } from '../location/soloGame';
import { claimLocation } from '../location/games';
import { claimSubmissions } from '../location/submissions';
import { setupLocationSocket } from '../location/rooms';
import { startLocationDailyScheduler } from '../location/dailyScheduler';

import cardRoutes, { adminCardRoutes, cardStatsRouter } from '../card-link/routes';
import { cachedCardConfig } from '../card-link/operations';
import { cardSoloAdapter } from '../card-link/soloGame';
import { claimCardResults } from '../card-link/claims';
import { setupCardSocket } from '../card-link/socket';

import { timelineAdmin, timelineMedia, timelineRoutes, timelineStats } from '../timeline-sort/routes';
import { catalogImportBytes } from '../timeline-sort/rules';
import { timelineSolo } from '../timeline-sort/games';
import { claimTimeline } from '../timeline-sort/claims';
import { setupTimelineSocket } from '../timeline-sort/socket';
import { summary as timelineSummary } from '../timeline-sort/stats';
import { countActiveTimelinePractice, TIMELINE_PRACTICE_PRESENCE_KEY } from '../timeline-sort/practiceStore';
import { countActiveTimelineFriend, TIMELINE_FRIEND_PRESENCE_KEY } from '../timeline-sort/roomStore';

import { gridAdmin, gridMedia, gridRoutes, gridStats } from '../grid/routes';
import { expireGridPractice, gridSolo, prepareDaily as prepareGridDaily } from '../grid/games';
import { claimGrid } from '../grid/claim';
import { gridPlayerList } from '../grid/playerList';
import { career as gridCareer } from '../grid/stats';
import { countActiveGridPractice, GRID_PRACTICE_PRESENCE_KEY } from '../grid/practiceStore';

import { chainAdmin, chainStats } from '../cs-chain/routes';
import { chainPlayerList, chainSolo, claimChain } from '../cs-chain/games';
import { setupChainSocket } from '../cs-chain/socket';
import { career as chainCareer } from '../cs-chain/stats';
import {
  CHAIN_ROOMS_PRESENCE_KEY,
  CHAIN_SOLO_PRESENCE_KEY,
  countActiveChainRooms,
  countActiveChainSolo,
} from '../cs-chain/activeStore';

import { timelineNewsAdmin } from '../timeline-news/routes';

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

const locationAssetsRouter = Router();
locationAssetsRouter.use(
  publicSubmissionAssetGuard,
  express.static(assetDirectory, { index: false, fallthrough: false, maxAge: '1y', immutable: true }),
);

const gridRosterHashSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const GAME_MODULES: readonly GameModule[] = [
  {
    id: 'location',
    schema: GAME_SCHEMAS.location,
    routes: {
      preBodyGate: [
        { path: '/api/admin/location', router: adminLocationRoutes },
        // Screenshot bodies must be handled before the generic 64 KiB JSON/body gate.
        { path: '/api/location/submissions', router: locationSubmissionRoutes },
      ],
      public: [
        { path: '/api/location', router: locationRoutes },
        { path: '/location-assets', router: locationAssetsRouter },
      ],
      stats: locationStats,
    },
    solo: {
      variant: 'location',
      definition: ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS.location,
      adapter: locationSoloAdapter,
    },
    adminPendingCount: async (k) => {
      const row = await k('location_submissions').count({ count: '*' }).first();
      return { submissions: Number(row?.count ?? 0) };
    },
    claim: async ({ guestKey, userId, username }) => {
      const displayName = userNameFromUsername(username);
      const claimed = await claimLocation(guestKey, userId, displayName);
      await claimSubmissions(guestKey, userId, displayName);
      return claimed;
    },
    presence: {
      zsetKeys: () => [locationPresenceKey('daily'), locationPresenceKey('random')],
      countModes: async (now) => {
        const client = redis();
        if (!client) throw new Error('REDIS_UNAVAILABLE');
        await ensureLocationPresenceIndex();
        const [locationRooms, locationRandom] = await Promise.all([
          client.zRange(redisKey('location:rooms'), 0, -1),
          client.zCount(locationPresenceKey('random'), now + 1, '+inf'),
        ]);
        let activeRooms = 0;
        for (let offset = 0; offset < locationRooms.length; offset += 100) {
          // These scores are maintenance times, NOT expiry times.
          const keys = locationRooms.slice(offset, offset + 100).map((id) => redisKey(`location:room:${id}`));
          if (keys.length) activeRooms += await client.exists(keys);
        }
        return { locationRooms: activeRooms, locationRandom };
      },
    },
    setupSocket: setupLocationSocket,
    startWorkers: () => [{ name: 'location-daily', stop: startLocationDailyScheduler() }],
  },
  {
    id: 'card-link',
    schema: GAME_SCHEMAS['card-link'],
    routes: {
      preBodyGate: [
        {
          path: '/api/admin/card-link/careers',
          adminImportLimitBytes: config.adminImportBodyLimitBytes,
          method: 'use',
        },
      ],
      public: [{ path: '/api/card-link', router: cardRoutes }],
      admin: [{ path: '/api/admin/card-link', router: adminCardRoutes }],
      stats: cardStatsRouter,
    },
    solo: {
      variant: 'card-link',
      definition: ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS['card-link'],
      adapter: cardSoloAdapter,
    },
    runtimeAvailability: async () => {
      try {
        const card = await cachedCardConfig();
        return {
          cardLink: {
            enabled: Boolean(card.enabled),
            scenes: {
              practice: Boolean(card.scenes.practice),
              daily: Boolean(card.scenes.daily),
              friend: Boolean(card.scenes.friend),
              ranked: Boolean(card.scenes.ranked),
            },
          },
        };
      } catch {
        return {
          cardLink: {
            enabled: false,
            scenes: { practice: true, daily: true, friend: true, ranked: true },
          },
        };
      }
    },
    adminPendingCount: async (k) => {
      const row = await k('card_career_reviews')
        .whereIn('status', ['pending', 'conflict'])
        .count({ count: '*' })
        .first();
      return { careers: Number(row?.count ?? 0) };
    },
    claim: ({ guestKey, userId }) => claimCardResults(guestKey, userId),
    presence: {
      countModes: async () => {
        const cards = await db('card_matches')
          .whereNot('scene', 'daily')
          .whereIn('status', ['waiting', 'preparing', 'playing', 'roundOver'])
          .select('scene')
          .count<Array<{ scene: string; count: number | string }>>({ count: '*' })
          .groupBy('scene');
        const scenes = { practice: 'cardSingle', friend: 'cardFriend', ranked: 'cardRanked' } as const;
        const counts: Partial<PresenceModes> = { cardSingle: 0, cardFriend: 0, cardRanked: 0 };
        for (const row of cards) {
          const key = scenes[row.scene as keyof typeof scenes];
          if (key) counts[key] = Number(row.count);
        }
        return counts;
      },
    },
    setupSocket: setupCardSocket,
  },
  {
    id: 'timeline-sort',
    schema: GAME_SCHEMAS['timeline-sort'],
    routes: {
      prePow: [{ path: '/api/timeline-sort/media', router: timelineMedia }],
      preBodyGate: [
        {
          path: '/api/admin/timeline-sort/import',
          adminImportLimitBytes: catalogImportBytes,
          method: 'post',
        },
        {
          path: '/api/admin/timeline-sort/media',
          adminImportLimitBytes: config.adminImportBodyLimitBytes,
          method: 'use',
        },
      ],
      public: [{ path: '/api/timeline-sort', router: timelineRoutes }],
      admin: [{ path: '/api/admin/timeline-sort', router: timelineAdmin }],
      stats: timelineStats,
    },
    solo: {
      variant: 'timeline-sort',
      definition: ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS['timeline-sort'],
      adapter: timelineSolo,
    },
    runtimeAvailability: async (k) => {
      try {
        const row = await k('timeline_catalog')
          .where({ id: 1 })
          .first('entry_enabled', 'games_enabled');
        if (!row) return { timeline: { entry: true, newGames: true } };
        return {
          timeline: {
            entry: Boolean(row.entry_enabled),
            newGames: Boolean(row.games_enabled),
          },
        };
      } catch {
        return { timeline: { entry: true, newGames: true } };
      }
    },
    playerPerformance: async (_k, identityKey) => {
      const timeline = await timelineSummary(identityKey);
      return timeline.completed || timeline.abandoned ? { timeline } : {};
    },
    claim: ({ guestKey, userId, username }) => claimTimeline(guestKey, userId, userNameFromUsername(username)),
    presence: {
      zsetKeys: () => [TIMELINE_PRACTICE_PRESENCE_KEY(), TIMELINE_FRIEND_PRESENCE_KEY()],
      countModes: async (now) => {
        const [timeline, timelineRedis, timelineRooms, timelineRoomsRedis] = await Promise.all([
          db('timeline_games').where({ status: 'playing', scene: 'practice' }).where('expires_at', '>', now).count({ n: 'id' }).first(),
          countActiveTimelinePractice(now),
          db('timeline_rooms').whereIn('status', ['waiting', 'playing']).count({ n: 'id' }).first(),
          countActiveTimelineFriend(now),
        ]);
        return {
          timelinePractice: Number(timeline?.n ?? 0) + timelineRedis,
          timelineFriend: Number(timelineRooms?.n ?? 0) + timelineRoomsRedis,
        };
      },
    },
    setupSocket: setupTimelineSocket,
  },
  {
    id: 'grid',
    schema: GAME_SCHEMAS.grid,
    routes: {
      prePow: [{ path: '/api/grid/media', router: gridMedia }],
      preBodyGate: [
        {
          path: ['/api/admin/grid/import', '/api/admin/grid/database/import', '/api/admin/grid/media'],
          adminImportLimitBytes: catalogImportBytes,
          method: 'post',
        },
      ],
      public: [{ path: '/api/grid', router: gridRoutes }],
      admin: [{ path: '/api/admin/grid', router: gridAdmin }],
      stats: gridStats,
    },
    solo: {
      variant: 'grid',
      definition: ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS.grid,
      adapter: gridSolo,
    },
    playerPerformance: async (_k, identityKey) => {
      const grid = await gridCareer(identityKey);
      return grid.personal.played ? { grid: grid.personal } : {};
    },
    playerListScope: {
      param: 'gridRoster',
      schema: gridRosterHashSchema,
      private: false,
      resolve: (_k, hash) => gridPlayerList(hash),
    },
    claim: ({ guestKey, userId }) => claimGrid(guestKey, userId),
    presence: {
      zsetKeys: () => [GRID_PRACTICE_PRESENCE_KEY()],
      countModes: async (now) => {
        const [grids, gridsRedis] = await Promise.all([
          db('grid_games')
            .where({ finished: false, mode: 'practice' })
            .whereNotNull('slot')
            .where('expires_at', '>', now)
            .count({ n: 'id' })
            .first(),
          countActiveGridPractice(now),
        ]);
        return { gridPractice: Number(grids?.n ?? 0) + gridsRedis };
      },
    },
    startWorkers: () => [
      { name: 'grid-daily', stop: startDailyScheduler('grid', prepareGridDaily) },
      { name: 'grid-expiry', stop: startLeasedWorker('grid-expiry', 30_000, () => expireGridPractice(db)) },
    ],
  },
  {
    id: 'cs-chain',
    schema: GAME_SCHEMAS['cs-chain'],
    routes: {
      admin: [{ path: '/api/admin/cs-chain', router: chainAdmin }],
      stats: chainStats,
    },
    solo: {
      variant: 'cs-chain',
      definition: ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS['cs-chain'],
      adapter: chainSolo,
    },
    playerPerformance: async (_k, identityKey) => {
      const chain = await chainCareer(identityKey);
      return Object.values(chain).some((scene) => scene.played) ? { chain } : {};
    },
    playerListScope: {
      param: 'chainGame',
      schema: z.uuid(),
      private: true,
      resolve: (k, gameId, ownerKey) => chainPlayerList(k, gameId, ownerKey),
    },
    claim: ({ guestKey, userId }) => claimChain(guestKey, userId),
    presence: {
      zsetKeys: () => [CHAIN_SOLO_PRESENCE_KEY(), CHAIN_ROOMS_PRESENCE_KEY()],
      countModes: async (now) => {
        const [chainSoloCount, chainSoloRedis, chainRooms, chainRoomsRedis] = await Promise.all([
          db('chain_games').where({ scene: 'solo', finished: false }).where('deadline', '>', now).count({ n: 'id' }).first(),
          countActiveChainSolo(now),
          db('chain_rooms').whereIn('status', ['waiting', 'confirm', 'playing']).count({ n: 'id' }).first(),
          countActiveChainRooms(now),
        ]);
        return {
          chainSolo: Number(chainSoloCount?.n ?? 0) + chainSoloRedis,
          chainRooms: Number(chainRooms?.n ?? 0) + chainRoomsRedis,
        };
      },
    },
    setupSocket: setupChainSocket,
  },
  {
    id: 'timeline-news',
    schema: GAME_SCHEMAS['timeline-news'],
    routes: {
      preBodyGate: [{ path: '/api/admin/timeline-news', router: timelineNewsAdmin }],
    },
  },
];
