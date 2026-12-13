import { presenceItems, withI18n } from '../../../client/src/modes/manifest';
import type { GameModeDescriptor } from '../../../client/src/modes/registry';
import { roomSessionKeys } from '../../../client/src/utils/sessionStorage';

export const chainRoutes = {
  csChain: withI18n(['chain'], () => import('./Page')),
} as const;

export const chainMode: GameModeDescriptor = {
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
    loadComponent: withI18n(['chain'], () => import('./Stats')),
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
};
