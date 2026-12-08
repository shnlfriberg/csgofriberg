import type { TFunction } from 'i18next';

export function teamLabel(t: TFunction, team: string): string {
  return team === '未签约/已下放' ? t('player.freeAgentOrBenched') : team;
}
