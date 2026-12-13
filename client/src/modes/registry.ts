import { locationMode, locationRoutes } from '../../../games/location/client/manifest';
import { cardLinkMode, cardLinkRoutes } from '../../../games/card-link/client/manifest';
import { timelineMode, timelineRoutes } from '../../../games/timeline-sort/client/manifest';
import { gridMode, gridRoutes } from '../../../games/grid/client/manifest';
import { chainMode, chainRoutes } from '../../../games/cs-chain/client/manifest';
import { soupMode, soupRoutes } from '../../../games/turtle-soup/client/manifest';
import type { ComponentType } from 'react';
import type { GameId, PresenceModes, PresenceStatsModes } from '@friberg/shared-core';
import type { I18nBundleId } from '../i18n/lazyBundles';
import { presenceItems } from './manifest';
import type { CareerSummaries } from '../types';

export type LazyComponentModule<T extends ComponentType<any> = ComponentType<any>> = {
  default: T;
};

export type LazyComponentLoader<T extends ComponentType<any> = ComponentType<any>> = () => Promise<LazyComponentModule<T>>;

export type ModeId =
  | 'classic'
  | 'turtle-soup'
  | 'location'
  | 'card-link'
  | 'timeline-sort'
  | 'cs-chain'
  | 'grid';

export type LeaderboardMode =
  | 'single'
  | 'multi'
  | 'turtle-soup'
  | 'location-contributions'
  | 'timeline-sort';

export type EntertainmentIconKey =
  | 'list-ordered'
  | 'map-pin'
  | 'soup'
  | 'card-link'
  | 'link-2'
  | 'grid-3x3';

export type PresenceModeKey = keyof PresenceModes;

/**
 * Strongly-typed lazy route loaders owned by game modes.
 * Kept in one `as const` map so `loadRouteModule` preserves exact component prop types
 * (for example `LocationGame`'s `{ mode: 'random' | 'daily' }` prop).
 */
export const MODE_ROUTE_LOADERS = {
  singleGame: () => import('../pages/SingleGame'),
  dailyChallenge: () => import('../pages/DailyChallenge'),
  multiLobby: () => import('../pages/MultiLobby'),
  multiRoom: () => import('../pages/MultiRoom'),
  ...locationRoutes,
  ...cardLinkRoutes,
  ...timelineRoutes,
  ...gridRoutes,
  ...chainRoutes,
  ...soupRoutes,
} as const satisfies Record<string, LazyComponentLoader>;

export type ModeRouteKey = keyof typeof MODE_ROUTE_LOADERS;
export type CoreRouteKey =
  | 'login'
  | 'emailVerify'
  | 'passwordReset'
  | 'singleLobby'
  | 'dailyLobby'
  | 'announcements'
  | 'notFound'
  | 'search'
  | 'stats'
  | 'leaderboard'
  | 'entertainment'
  | 'admin';
export type AnyRouteKey = ModeRouteKey | CoreRouteKey;

export interface ModeRouteDescriptor {
  key: ModeRouteKey;
  /** Exact path(s) or regex matched by `matchRouteKey` and `getNextLevelRoutes`. */
  match: string | readonly string[] | RegExp;
  /** Immediate next-level lazy routes reachable from this route. */
  nextLevel?: readonly AnyRouteKey[];
}

export interface ModeHubPreloadHint {
  /** Statically bundled hub path whose immediate next step belongs to this mode. */
  path: string;
  nextLevel: readonly AnyRouteKey[];
}

export interface EntertainmentCardDescriptor {
  order: number;
  path: string;
  routeKey: ModeRouteKey;
  icon: EntertainmentIconKey;
  titleKey: string;
  descKey: string;
  badgeKey?: string;
  accent?: string;
  availabilityKey?: 'timeline';
}

export interface DailyEntryDescriptor {
  order: number;
  path: string;
  routeKey: ModeRouteKey;
  titleKey: string;
  badgeKey: string;
}

export interface StatsTabDescriptor {
  order: number;
  variant: ModeId;
  labelKey: string;
  loadComponent?: LazyComponentLoader;
}

export interface LeaderboardTabDescriptor {
  order: number;
  mode: LeaderboardMode;
  labelKey: string;
  loadComponent?: LazyComponentLoader;
}

export type RoomLeaveStrategy =
  | { kind: 'round-action'; stateEvent: string; actionEvent: string }
  | { kind: 'control-action'; event: string }
  | { kind: 'socket-emit'; event: string; includeRoomId: boolean };

export interface RoomKernelDescriptor {
  gameId: GameId;
  path: string;
  sessionRoomKey?: (userId?: number | null) => string;
  canLeaveWhenPlaying: boolean;
  cannotLeavePlayingTitleKey?: string;
  leaveStrategy: RoomLeaveStrategy;
}

export interface PresenceItemDescriptor {
  key: PresenceModeKey;
  labelKey: string;
}

export interface PresenceFamilyDescriptor {
  order: number;
  familyId: string;
  familyLabelKey: string;
  singleKeys: readonly PresenceModeKey[];
  roomKeys: readonly PresenceModeKey[];
  dailyKeys: readonly PresenceModeKey[];
  items: readonly PresenceItemDescriptor[];
}

export interface GameModeDescriptor {
  id: ModeId;
  i18nBundles?: readonly I18nBundleId[];
  routeKeys: readonly ModeRouteKey[];
  routes: readonly ModeRouteDescriptor[];
  hubPreloadHints?: readonly ModeHubPreloadHint[];
  entertainmentCard?: EntertainmentCardDescriptor;
  dailyEntry?: DailyEntryDescriptor;
  statsTab?: StatsTabDescriptor;
  careerField?: keyof CareerSummaries;
  leaderboardTab?: LeaderboardTabDescriptor | readonly LeaderboardTabDescriptor[];
  roomKernel?: RoomKernelDescriptor;
  presence: PresenceFamilyDescriptor;
}

/**
 * Single source of truth for frontend game mode registration.
 * Consumed by routing/preloading, Entertainment lobby, Daily lobby, Stats,
 * Leaderboard, Room Kernel/OccupiedRoomDialog, and Admin Presence/Dashboard.
 */
export const GAME_MODES: readonly GameModeDescriptor[] = [
  {
    id: 'classic',
    routeKeys: ['singleGame', 'dailyChallenge', 'multiLobby', 'multiRoom'],
    routes: [
      { key: 'singleGame', match: /^\/single\/[^/]+$/ },
      { key: 'dailyChallenge', match: /^\/daily\/[^/]+$/ },
      { key: 'multiLobby', match: '/multi', nextLevel: ['multiRoom'] },
      { key: 'multiRoom', match: '/multi/room' },
    ],
    hubPreloadHints: [
      { path: '/single', nextLevel: ['singleGame'] },
    ],
    statsTab: {
      order: 1,
      variant: 'classic',
      labelKey: 'soup.classic',
    },
    leaderboardTab: [
      { order: 1, mode: 'single', labelKey: 'leaderboard.single' },
      { order: 2, mode: 'multi', labelKey: 'leaderboard.multi' },
    ],
    roomKernel: {
      gameId: 'classic',
      path: '/multi/room',
      canLeaveWhenPlaying: true,
      leaveStrategy: { kind: 'socket-emit', event: 'room:leave', includeRoomId: false },
    },
    presence: {
      order: 1,
      familyId: 'classic',
      familyLabelKey: 'adminUi.familyClassic',
      singleKeys: ['classicSingle'],
      dailyKeys: ['classicDaily'],
      roomKeys: ['classicRooms', 'relayRooms', 'relay2v2Rooms'],
      items: presenceItems(['classicSingle', 'classicDaily', 'classicRooms', 'relayRooms', 'relay2v2Rooms']),
    },
  },
  soupMode,
  locationMode,
  timelineMode,
  chainMode,
  gridMode,
  cardLinkMode,
];

const MODES_BY_ID = new Map<ModeId, GameModeDescriptor>(GAME_MODES.map((mode) => [mode.id, mode]));

const ROOM_KERNEL_BY_GAME_ID = new Map<GameId, RoomKernelDescriptor>(
  GAME_MODES.flatMap((mode) => (mode.roomKernel ? [[mode.roomKernel.gameId, mode.roomKernel] as const] : []))
);

const ENTERTAINMENT_MODES: readonly (GameModeDescriptor & { entertainmentCard: EntertainmentCardDescriptor })[] =
  GAME_MODES
    .filter((mode): mode is GameModeDescriptor & { entertainmentCard: EntertainmentCardDescriptor } => Boolean(mode.entertainmentCard))
    .sort((a, b) => a.entertainmentCard.order - b.entertainmentCard.order);

const DAILY_ENTRIES: readonly DailyEntryDescriptor[] = GAME_MODES
  .flatMap((mode) => (mode.dailyEntry ? [mode.dailyEntry] : []))
  .sort((a, b) => a.order - b.order);

const STATS_TAB_MODES: readonly (GameModeDescriptor & { statsTab: StatsTabDescriptor })[] = GAME_MODES
  .filter((mode): mode is GameModeDescriptor & { statsTab: StatsTabDescriptor } => Boolean(mode.statsTab))
  .sort((a, b) => a.statsTab.order - b.statsTab.order);

const LEADERBOARD_TABS: readonly LeaderboardTabDescriptor[] = GAME_MODES
  .flatMap((mode) => {
    if (!mode.leaderboardTab) return [];
    return Array.isArray(mode.leaderboardTab) ? mode.leaderboardTab : [mode.leaderboardTab];
  })
  .sort((a, b) => a.order - b.order);

const PRESENCE_FAMILIES: readonly PresenceFamilyDescriptor[] = GAME_MODES
  .map((mode) => mode.presence)
  .sort((a, b) => a.order - b.order);

export function getModeById(id: ModeId): GameModeDescriptor | undefined {
  return MODES_BY_ID.get(id);
}

export function getEntertainmentModes(): readonly (GameModeDescriptor & { entertainmentCard: EntertainmentCardDescriptor })[] {
  return ENTERTAINMENT_MODES;
}

export function getDailyEntries(): readonly DailyEntryDescriptor[] {
  return DAILY_ENTRIES;
}

export function getRoomKernelMode(gameId: GameId): RoomKernelDescriptor | undefined {
  return ROOM_KERNEL_BY_GAME_ID.get(gameId);
}

export function getStatsTabModes(): readonly (GameModeDescriptor & { statsTab: StatsTabDescriptor })[] {
  return STATS_TAB_MODES;
}

export function getLeaderboardTabs(): readonly LeaderboardTabDescriptor[] {
  return LEADERBOARD_TABS;
}

export function getPresenceFamilies(): readonly PresenceFamilyDescriptor[] {
  return PRESENCE_FAMILIES;
}

export interface PresenceTotals {
  singles: number;
  rooms: number;
  daily: number;
  total: number;
}

export function computePresenceTotals(modes: PresenceStatsModes): PresenceTotals {
  let solo = 0;
  let daily = 0;
  let rooms = 0;
  for (const family of PRESENCE_FAMILIES) {
    for (const key of family.singleKeys) solo += modes[key] ?? 0;
    for (const key of family.dailyKeys) daily += modes[key] ?? 0;
    for (const key of family.roomKeys) rooms += modes[key] ?? 0;
  }
  const singles = solo + daily;
  return { singles, rooms, daily, total: singles + rooms };
}

function matchesRoutePattern(pathname: string, match: ModeRouteDescriptor['match']): boolean {
  if (typeof match === 'string') return pathname === match;
  if (match instanceof RegExp) return match.test(pathname);
  return match.includes(pathname);
}

export function matchModeRouteKey(pathname: string): ModeRouteKey | null {
  for (const mode of GAME_MODES) {
    for (const route of mode.routes) {
      if (matchesRoutePattern(pathname, route.match)) return route.key;
    }
  }
  return null;
}

export function getModeNextLevelRoutes(pathname: string): AnyRouteKey[] | null {
  for (const mode of GAME_MODES) {
    if (mode.hubPreloadHints) {
      for (const hint of mode.hubPreloadHints) {
        if (hint.path === pathname) return [...hint.nextLevel];
      }
    }
    for (const route of mode.routes) {
      if (matchesRoutePattern(pathname, route.match)) {
        return route.nextLevel ? [...route.nextLevel] : [];
      }
    }
  }
  return null;
}
