import type { TFunction } from 'i18next';

export function teamLabel(t: TFunction, team: string): string {
  if (team === '未签约/已下放') return t('player.freeAgentOrBenched');
  if (team === '退役') return t('player.retiredTeam');
  return team;
}
