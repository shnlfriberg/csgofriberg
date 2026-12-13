import type { AnswerInfo } from '../components/AnswerOverlay';
import type { PlayerStatsView } from '../components/PlayerStatsDialog';
import type { MultiplayerGuessFeedback, RoomState } from '../types';

export interface SocketErrorAck {
  code?: string;
  occupied?: unknown;
}

export interface RoomAck extends SocketErrorAck {
  room?: RoomState;
  role?: 'player' | 'spectator';
  selfKey?: string;
  serverNow?: number;
}

export interface LeaveRoomAck extends SocketErrorAck {
  ok?: boolean;
  retryAt?: number;
  serverNow?: number;
}

export interface MatchStartAck extends SocketErrorAck {
  room?: RoomState;
  queued?: boolean;
  retryAt?: number;
  serverNow?: number;
}

export interface GuessAck extends SocketErrorAck {
  room?: RoomState;
  retryAfterMs?: number;
  cooldownMs?: number;
}

export interface PlayerStatsAck extends SocketErrorAck {
  playerKey?: string;
  displayId?: string;
  stats?: PlayerStatsView['stats'];
}

export interface RoundOver {
  winnerKey: string | null;
  winnerTeam?: 'a' | 'b' | null;
  reason: string;
  nextRoundAt: number | null;
  answer: AnswerInfo | null;
}

export interface MatchOver {
  winnerKey: string | null;
  winnerTeam?: 'a' | 'b' | null;
  reason: string;
  answer: AnswerInfo | null;
}

export interface RelayAbort {
  reason: 'player_left' | 'disconnect_timeout';
  playerKey: string;
}

export interface RoomStateProbe {
  roomId: string;
  roundId: number;
  stateVersion: number;
  status: RoomState['status'];
  gameMode: 'classic' | 'relay' | 'relay2v2';
  currentTurnKey: string | null;
}

export interface ServerClockAnchor {
  serverNow: number;
  clientNow: number;
}

export interface AnnotatedGuess {
  feedback: MultiplayerGuessFeedback;
  label: string;
  tone?: 'self' | 'other';
}

export const DEFAULT_ROUND_DURATION_MS = 120_000;
