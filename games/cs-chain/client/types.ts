import type { TFunction } from 'i18next';
import { countryLabel, regionLabel } from '../../../client/src/utils/playerGeography';
import { playerRoleLabel } from '../../../client/src/utils/playerRoles';
export type Scene = 'solo' | 'friend' | 'match';
type EndReason = 'full' | 'timeout' | 'outOfLives';
export type Outcome = 'win' | 'loss' | 'draw' | EndReason;
export interface Game {
  gameId: string;
  topic: string;
  scene: Scene;
  turn: number;
  active: number;
  me: number;
  deadline: number;
  serverTime: number;
  finished: boolean;
  end: EndReason | null;
  maxLives: number | null;
  feedback: string | null;
  seats: { name: string; side: number; score: number; outcome: Outcome | null; remaining: number; lives: number | null }[];
  eligibleCount: number;
  moves: { side: number; nickname: string; at: number; remaining: number; verdict: string }[];
}
export interface Room {
  id: string;
  code: string | null;
  round: string;
  revision: number;
  phase: 'waiting' | 'confirm' | 'playing' | 'finished';
  scene: Scene;
  until: number;
  serverTime: number;
  game: Game | null;
  feedback?: string | null;
  seats: { me: boolean; name: string; ready: boolean; vote: boolean; online: boolean }[];
}
export interface RecordItem {
  id: string;
  topic: string;
  scene: Scene;
  score: number;
  outcome: Outcome;
  created_at: number;
}
export type Career = Record<
  Scene,
  {
    played: number;
    best: number;
    average: number;
    full: number;
    win: number;
    loss: number;
    draw: number;
    winRate: number;
  }
>;
export function topicLabel(t: TFunction, topic: string) {
  return topic
    .split('&')
    .map((atom) => {
      const [key, value] = atom.split(':');
      const v =
        key === 'country'
          ? countryLabel(t, value)
          : key === 'region'
            ? regionLabel(t, value)
            : key === 'role'
              ? playerRoleLabel(value, t)
              : value;
      return String(t('chain.' + key, { v }));
    })
    .join(t('chain.and'));
}
