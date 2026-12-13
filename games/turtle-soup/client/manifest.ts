import { presenceItems, withI18n } from '../../../client/src/modes/manifest';
import type { GameModeDescriptor } from '../../../client/src/modes/registry';

export const soupRoutes = {
  turtleSoupLobby: withI18n(['soup'], () => import('./pages/TurtleSoupLobby')),
  turtleSoupGame: withI18n(['soup'], () => import('./pages/TurtleSoupGame')),
} as const;

export const soupMode: GameModeDescriptor = {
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
};
