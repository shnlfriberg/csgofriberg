import i18n from '../i18n';
import type { TFunction } from 'i18next';
import { playerRoleKey } from '@friberg/card-link-core';

export { playerRoleKey };

export const PLAYER_ROLE_OPTIONS = [
  { value: 'Rifler', labelKey: 'player.roles.rifler' },
  { value: 'AWPer', labelKey: 'player.roles.awper' },
  { value: 'Coach', labelKey: 'player.roles.coach' },
] as const;

export function playerRoleLabel(role: string, t: TFunction = i18n.t): string {
  const key = playerRoleKey(role);
  return key ? t('player.roles.' + key) : role;
}
