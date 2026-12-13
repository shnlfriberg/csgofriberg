import type { ComponentType } from 'react';
import type { GameId, PresenceModes, PresenceStatsModes } from '@friberg/shared-core';
import { ensureI18nBundles, type I18nBundleId } from '../i18n/lazyBundles';
import { roomSessionKeys } from '../utils/sessionStorage';
import type { CareerSummaries } from '../types';

export type LazyComponentModule<T extends ComponentType<any> = ComponentType<any>> = {
  default: T;
};

export type LazyComponentLoader<T extends ComponentType<any> = ComponentType<any>> = () => Promise<LazyComponentModule<T>>;

function withI18n<T extends ComponentType<any>>(
  bundles: readonly I18nBundleId[],
  loader: LazyComponentLoader<T>
): LazyComponentLoader<T> {
  return () => Promise.all([loader(), ensureI18nBundles(...bundles)]).then(([mod]) => mod);
}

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
  locationMenu: withI18n(['location'], () => import('../pages/LocationMenu')),
  locationGame: withI18n(['location'], () => import('../pages/LocationGame')),
  locationMulti: withI18n(['location'], () => import('../pages/LocationMulti')),
  locationHistory: withI18n(['location'], () => import('../pages/LocationHistory')),
  locationSubmission: withI18n(['location'], () => import('../pages/LocationSubmission')),
  timelineSort: withI18n(['timeline'], () => import('../pages/TimelineSort')),
  csChain: withI18n(['chain'], () => import('../cs-chain/Page')),
  grid: withI18n(['grid'], () => import('../grid/GridPage')),
  cardLink: withI18n(['card'], () => import('../pages/CardLink')),
  turtleSoupLobby: withI18n(['soup'], () => import('../pages/TurtleSoupLobby')),
  turtleSoupGame: withI18n(['soup'], () => import('../pages/TurtleSoupGame')),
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

const presenceItems = (keys: readonly PresenceModeKey[]): readonly PresenceItemDescriptor[] =>
  keys.map((key) => ({ key, labelKey: `presence.${key}` }));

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
  {
    id: 'turtle-soup',
    i18nBundles: ['soup'],
    routeKeys: ['turtleSoupLobby', 'turtleSoupGame'],
    routes: [
      { key: 'turtleSoupLobby', match: '/turtle-soup', nextLevel: ['turtleSoupGame'] },
      { key: 'turtleSoupGame', match: /^\/turtle-soup\/[^/]+$/, nextLevel: ['turtleSoupLobby', 'stats', 'leaderboard'] },
    ],
    entertainmentCard: {
      order: 3,
      path: '/turtle-soup',
      routeKey: 'turtleSoupLobby',
      icon: 'soup',
      titleKey: 'soup.title',
      descKey: 'soup.description',
      accent: '#ba95ed',
    },
    statsTab: {
      order: 2,
      variant: 'turtle-soup',
      labelKey: 'soup.shortTitle',
    },
    leaderboardTab: {
      order: 3,
      mode: 'turtle-soup',
      labelKey: 'soup.shortTitle',
    },
    presence: {
      order: 2,
      familyId: 'soup',
      familyLabelKey: 'adminUi.familySoup',
      singleKeys: ['turtleSoup'],
      dailyKeys: [],
      roomKeys: [],
      items: presenceItems(['turtleSoup']),
    },
  },
  {
    id: 'location',
    i18nBundles: ['location'],
    routeKeys: ['locationMenu', 'locationGame', 'locationMulti', 'locationHistory', 'locationSubmission'],
    routes: [
      { key: 'locationMenu', match: '/entertainment/location', nextLevel: ['locationGame', 'locationMulti'] },
      {
        key: 'locationGame',
        match: ['/entertainment/location/random', '/entertainment/location/daily'],
        nextLevel: ['locationMenu', 'stats'],
      },
      { key: 'locationMulti', match: '/entertainment/location/multi', nextLevel: ['locationMenu', 'stats'] },
      { key: 'locationHistory', match: '/entertainment/location/history' },
      {
        key: 'locationSubmission',
        match: '/entertainment/location/submit',
        nextLevel: ['locationMenu', 'stats', 'leaderboard'],
      },
    ],
    entertainmentCard: {
      order: 2,
      path: '/entertainment/location',
      routeKey: 'locationMenu',
      icon: 'map-pin',
      titleKey: 'location.title',
      descKey: 'location.subtitle',
      accent: '#ffb64e',
    },
    statsTab: {
      order: 3,
      variant: 'location',
      labelKey: 'location.title',
      loadComponent: withI18n(['location'], () => import('../location/LocationStats')),
    },
    leaderboardTab: {
      order: 4,
      mode: 'location-contributions',
      labelKey: 'location.contributorBoard',
      loadComponent: withI18n(['location'], () => import('../location/ContributorLeaderboard')),
    },
    roomKernel: {
      gameId: 'location',
      path: '/entertainment/location/multi',
      sessionRoomKey: roomSessionKeys.location,
      canLeaveWhenPlaying: true,
      leaveStrategy: { kind: 'socket-emit', event: 'location:room:leave', includeRoomId: true },
    },
    presence: {
      order: 3,
      familyId: 'location',
      familyLabelKey: 'adminUi.familyLocation',
      singleKeys: ['locationRandom'],
      dailyKeys: ['locationDaily'],
      roomKeys: ['locationRooms'],
      items: presenceItems(['locationDaily', 'locationRandom', 'locationRooms']),
    },
  },
  {
    id: 'timeline-sort',
    careerField: 'timeline',
    i18nBundles: ['timeline'],
    routeKeys: ['timelineSort'],
    routes: [
      { key: 'timelineSort', match: '/entertainment/timeline-sort', nextLevel: ['stats', 'entertainment'] },
    ],
    entertainmentCard: {
      order: 1,
      path: '/entertainment/timeline-sort',
      routeKey: 'timelineSort',
      icon: 'list-ordered',
      titleKey: 'timeline.title',
      descKey: 'timeline.intro',
      accent: '#94ad53',
      availabilityKey: 'timeline',
    },
    dailyEntry: {
      order: 1,
      path: '/entertainment/timeline-sort?scene=daily',
      routeKey: 'timelineSort',
      titleKey: 'timeline.title',
      badgeKey: 'timeline.daily',
    },
    statsTab: {
      order: 5,
      variant: 'timeline-sort',
      labelKey: 'timeline.title',
      loadComponent: withI18n(['timeline'], () => import('../timeline-sort/Stats')),
    },
    leaderboardTab: {
      order: 5,
      mode: 'timeline-sort',
      labelKey: 'timeline.title',
      loadComponent: withI18n(['timeline'], () => import('../timeline-sort/Leaderboard')),
    },
    roomKernel: {
      gameId: 'timeline-sort',
      path: '/entertainment/timeline-sort?scene=friend',
      sessionRoomKey: roomSessionKeys.timeline,
      canLeaveWhenPlaying: true,
      leaveStrategy: { kind: 'round-action', stateEvent: 'timeline:state', actionEvent: 'timeline:action' },
    },
    presence: {
      order: 4,
      familyId: 'timeline',
      familyLabelKey: 'timeline.title',
      singleKeys: ['timelinePractice'],
      dailyKeys: ['timelineDaily'],
      roomKeys: ['timelineFriend'],
      items: presenceItems(['timelinePractice', 'timelineDaily', 'timelineFriend']),
    },
  },
  {
    id: 'cs-chain',
    careerField: 'chain',
    i18nBundles: ['chain'],
    routeKeys: ['csChain'],
    routes: [
      { key: 'csChain', match: /^\/entertainment\/cs-chain(?:\/[^/]+)?$/, nextLevel: ['stats', 'entertainment'] },
    ],
    entertainmentCard: {
      order: 5,
      path: '/entertainment/cs-chain',
      routeKey: 'csChain',
      icon: 'link-2',
      titleKey: 'chain.title',
      descKey: 'chain.intro',
      accent: '#85a454',
    },
    statsTab: {
      order: 7,
      variant: 'cs-chain',
      labelKey: 'chain.title',
      loadComponent: withI18n(['chain'], () => import('../cs-chain/Stats')),
    },
    roomKernel: {
      gameId: 'cs-chain',
      path: '/entertainment/cs-chain/multi',
      sessionRoomKey: roomSessionKeys.chain,
      canLeaveWhenPlaying: false,
      cannotLeavePlayingTitleKey: 'chain.running',
      leaveStrategy: { kind: 'round-action', stateEvent: 'chain:state', actionEvent: 'chain:action' },
    },
    presence: {
      order: 5,
      familyId: 'chain',
      familyLabelKey: 'chain.title',
      singleKeys: ['chainSolo'],
      dailyKeys: [],
      roomKeys: ['chainRooms'],
      items: presenceItems(['chainSolo', 'chainRooms']),
    },
  },
  {
    id: 'grid',
    careerField: 'grid',
    i18nBundles: ['grid'],
    routeKeys: ['grid'],
    routes: [
      { key: 'grid', match: /^\/entertainment\/grid(?:\/[^/]+)?$/, nextLevel: ['stats', 'entertainment'] },
    ],
    entertainmentCard: {
      order: 6,
      path: '/entertainment/grid',
      routeKey: 'grid',
      icon: 'grid-3x3',
      titleKey: 'grid.title',
      descKey: 'grid.intro',
      accent: '#72bed4',
    },
    dailyEntry: {
      order: 2,
      path: '/entertainment/grid/daily',
      routeKey: 'grid',
      titleKey: 'grid.title',
      badgeKey: 'grid.daily',
    },
    statsTab: {
      order: 6,
      variant: 'grid',
      labelKey: 'grid.title',
      loadComponent: withI18n(['grid'], () => import('../grid/Stats')),
    },
    presence: {
      order: 6,
      familyId: 'grid',
      familyLabelKey: 'grid.title',
      singleKeys: ['gridPractice'],
      dailyKeys: ['gridDaily'],
      roomKeys: [],
      items: presenceItems(['gridPractice', 'gridDaily']),
    },
  },
  {
    id: 'card-link',
    i18nBundles: ['card'],
    routeKeys: ['cardLink'],
    routes: [
      { key: 'cardLink', match: '/entertainment/card-link', nextLevel: ['stats', 'entertainment'] },
    ],
    entertainmentCard: {
      order: 4,
      path: '/entertainment/card-link',
      routeKey: 'cardLink',
      icon: 'card-link',
      titleKey: 'card.title',
      descKey: 'card.description',
      accent: '#74e38f',
    },
    statsTab: {
      order: 4,
      variant: 'card-link',
      labelKey: 'card.title',
      loadComponent: withI18n(['card'], () => import('../card-link/Stats')),
    },
    roomKernel: {
      gameId: 'card-link',
      path: '/entertainment/card-link',
      sessionRoomKey: roomSessionKeys.card,
      canLeaveWhenPlaying: true,
      leaveStrategy: { kind: 'control-action', event: 'card-link:control' },
    },
    presence: {
      order: 7,
      familyId: 'card',
      familyLabelKey: 'adminUi.familyCard',
      singleKeys: ['cardSingle'],
      dailyKeys: ['cardDaily'],
      roomKeys: ['cardFriend', 'cardRanked'],
      items: presenceItems(['cardSingle', 'cardDaily', 'cardFriend', 'cardRanked']),
    },
  },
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
