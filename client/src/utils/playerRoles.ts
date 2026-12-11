import i18n from '../i18n';
import type { TFunction } from 'i18next';

export const PLAYER_ROLE_OPTIONS = [
  { value: 'Rifler', labelKey: 'player.roles.rifler' },
  { value: 'AWPer', labelKey: 'player.roles.awper' },
  { value: 'Coach', labelKey: 'player.roles.coach' },
] as const;

const roleAliases: Record<string, string[]> = {
  rifler: ['rifle'],
  awper: ['awp', 'sniper'],
  'primary-awper': ['main-awp', 'main-awper', 'primary-awp'],
  'secondary-awper': ['second-awp', 'second-awper', 'secondary-awp'],
  igl: ['in-game-leader', 'ingame-leader'],
  'igl-awper': [],
  entry: ['entry-fragger'],
  lurker: ['lurk'],
  support: ['supporter', 'support-player'],
  anchor: ['site-anchor'],
  coach: ['head-coach'],
  'assistant-coach': [],
};

const roleKeys = new Map<string, string>();
for (const [key, aliases] of Object.entries(roleAliases)) {
  for (const spelling of [key, ...aliases]) roleKeys.set(spelling, key);
}

export function playerRoleKey(role: string) {
  return roleKeys.get(role.normalize('NFKC').trim().toLowerCase().replace(/[\s_-]+/g, '-'));
}

export function playerRoleLabel(role: string, t: TFunction = i18n.t): string {
  const key = playerRoleKey(role);
  return key ? t('player.roles.' + key) : role;
}
