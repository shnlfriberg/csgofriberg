import { presenceItems, withI18n } from '../../../client/src/modes/manifest';
import type { GameModeDescriptor } from '../../../client/src/modes/registry';
import { roomSessionKeys } from '../../../client/src/utils/sessionStorage';

export const timelineRoutes = {
  timelineSort: withI18n(['timeline'], () => import('./pages/TimelineSort')),
} as const;

export const timelineMode: GameModeDescriptor = {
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
    loadComponent: withI18n(['timeline'], () => import('./Stats')),
  },
  leaderboardTab: {
    order: 5,
    mode: 'timeline-sort',
    labelKey: 'timeline.title',
    loadComponent: withI18n(['timeline'], () => import('./Leaderboard')),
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
};
