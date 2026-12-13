import { presenceItems, withI18n } from '../../../client/src/modes/manifest';
import type { GameModeDescriptor } from '../../../client/src/modes/registry';

export const gridRoutes = {
  grid: withI18n(['grid'], () => import('./GridPage')),
} as const;

export const gridMode: GameModeDescriptor = {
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
    loadComponent: withI18n(['grid'], () => import('./Stats')),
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
};
