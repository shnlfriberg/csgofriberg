import { presenceItems, withI18n } from '../../../client/src/modes/manifest';
import type { GameModeDescriptor } from '../../../client/src/modes/registry';
import { roomSessionKeys } from '../../../client/src/utils/sessionStorage';

export const cardLinkRoutes = {
  cardLink: withI18n(['card'], () => import('./pages/CardLink')),
} as const;

export const cardLinkMode: GameModeDescriptor = {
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
    loadComponent: withI18n(['card'], () => import('./Stats')),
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
};
