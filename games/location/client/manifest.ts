import { presenceItems, withI18n } from '../../../client/src/modes/manifest';
import type { GameModeDescriptor } from '../../../client/src/modes/registry';
import { roomSessionKeys } from '../../../client/src/utils/sessionStorage';

export const locationRoutes = {
  locationMenu: withI18n(['location'], () => import('./pages/LocationMenu')),
  locationGame: withI18n(['location'], () => import('./pages/LocationGame')),
  locationMulti: withI18n(['location'], () => import('./pages/LocationMulti')),
  locationHistory: withI18n(['location'], () => import('./pages/LocationHistory')),
  locationSubmission: withI18n(['location'], () => import('./pages/LocationSubmission')),
} as const;

export const locationMode: GameModeDescriptor = {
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
    loadComponent: withI18n(['location'], () => import('./LocationStats')),
  },
  leaderboardTab: {
    order: 4,
    mode: 'location-contributions',
    labelKey: 'location.contributorBoard',
    loadComponent: withI18n(['location'], () => import('./ContributorLeaderboard')),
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
};
