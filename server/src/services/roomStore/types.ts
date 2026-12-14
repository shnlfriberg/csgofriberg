import { evalStateScript, redisKey, redisState } from '../../redis';
import { GuessFeedback } from '../../types';
import { config } from '../../config';
import { localOccupancy } from '../../rooms/kernel/occupancy';
import {
  getRoomGameModeDefinition,
  isRoomGameMode,
  type GameMode,
} from '../gameModes';

export type BoType = 1 | 3 | 5 | 7;
export type { GameMode } from '../gameModes';
export type RoomTeam = 'a' | 'b';
export type DbType = string;
export type MatchmakingPool = 'restricted' | 'verified';
export type RoomStatus = 'waiting' | 'starting' | 'playing' | 'round_over' | 'finished';

export const MATCHMAKING_ENTRY_TTL_MS = 300_000;

export interface RoomStateProbe {
  roomId: string;
  roundId: number;
  stateVersion: number;
  status: RoomStatus;
  gameMode: GameMode;
  currentTurnKey: string | null;
}

export interface StoredIdentity {
  key: string;
  userId: number | null;
  name: string;
  emailVerified?: boolean;
}

export interface QueuedIdentity extends StoredIdentity {
  queuedAt?: number;
  socketId: string;
  anonymous?: boolean;
  matchmakingPool?: MatchmakingPool;
}

export interface StoredPlayer extends StoredIdentity {
  socketId: string;
  ready: boolean;
  score: number;
  guesses: GuessFeedback[];
  guessTimes: Array<number | null>;
  lastGuessAt: number | null;
  skipped: boolean;
  connected: boolean;
  disconnectDeadline: number | null;
  eliminated: boolean;
  eliminationReason: 'player_left' | 'disconnect_timeout' | null;
  team: RoomTeam | null;
}

export interface StoredSpectator extends StoredIdentity {
  socketId: string;
  connected: boolean;
  disconnectDeadline: number | null;
}

export interface StoredRoundResult {
  round: number;
  winnerKey: string | null;
  reason: 'guessed' | 'exhausted' | 'timeout' | 'skipped' | 'surrender';
  matchOver: boolean;
  nextRoundAt: number | null;
  winnerTeam?: RoomTeam | null;
}

export interface StoredMatchResult {
  winnerKey: string | null;
  winnerTeam?: RoomTeam | null;
  winnerKeys?: string[];
  reason: string;
  forfeitedKey: string | null;
}

export interface StoredMatchReport {
  reporterKey: string;
  reportedKey: string;
  description: string;
  createdAt: number;
}

export interface StoredReplayRound {
  round: number;
  targetPlayerId: number;
  winnerKey: string | null;
  reason: string;
  guessesByPlayer: Record<string, number[]>;
  guessTimesByPlayer: Record<string, Array<number | null>>;
  sharedGuesses?: Array<{
    actorKey: string;
    playerId: number;
    guessedAt: number;
    guessTime: number;
  }>;
  winnerTeam?: RoomTeam | null;
  teamGuesses?: Record<RoomTeam, Array<{
    actorKey: string;
    playerId: number;
    guessedAt: number;
    guessTime: number;
  }>>;
  teamScores?: Record<RoomTeam, number>;
}

export interface StoredRelayGuess {
  actorKey: string;
  playerId: number;
  feedback: GuessFeedback;
  guessedAt: number;
  guessTime: number;
}

export interface StoredRoom {
  id: string;
  recordId: string;
  ownerIp: string;
  hostKey: string;
  status: RoomStatus;
  matchmaking: boolean;
  readyCheckEndsAt: number | null;
  dbType: DbType;
  boType: BoType;
  gameMode: GameMode;
  totalRounds: BoType;
  maxPlayers: number;
  currentTurnKey: string | null;
  relaySolvedRounds: number;
  relayGuesses: StoredRelayGuess[];
  teamScores: Record<RoomTeam, number>;
  teamTurnKeys: Record<RoomTeam, string | null>;
  teamGuesses: Record<RoomTeam, StoredRelayGuess[]>;
  teamLastGuessAt: Record<RoomTeam, number | null>;
  teamExhausted: Record<RoomTeam, boolean>;
  maxGuesses: number;
  guessIntervalMs: number;
  roundDurationMs: number;
  rematchAllowed: boolean;
  rematchInviterKey: string | null;
  rematchAcceptedKeys: string[];
  rematchRequiredKeys: string[];
  allowSpectators: boolean;
  verifiedOnly: boolean;
  anonymous: boolean;
  round: number;
  players: StoredPlayer[];
  spectators: StoredSpectator[];
  targetPlayerId: number | null;
  roundEndsAt: number | null;
  nextRoundAt: number | null;
  eventResults: Record<string, number>;
  roundResult: StoredRoundResult | null;
  matchResult: StoredMatchResult | null;
  reports: StoredMatchReport[];
  replayRounds: StoredReplayRound[];
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface RoomGuessTarget {
  round: number;
  targetPlayerId: number;
  maxGuesses: number;
  guessIntervalMs: number;
  roundDurationMs: number;
  gameMode?: GameMode;
  currentTurnKey?: string | null;
}

export interface ApplyRoomGuessInput {
  roomId: string;
  identity: string;
  socketId: string;
  expectedRound: number;
  eventId: string;
  targetPlayerId: number;
  feedback: GuessFeedback;
  maxGuesses: number;
  roundDurationMs: number;
  nextRoundDelayMs: number;
  minGuessIntervalMs: number;
  rateLimit: number;
  rateWindowSeconds: number;
  gameMode?: GameMode;
}

export type ApplyRoomGuessResult =
  | {
      kind: 'applied';
      feedback: GuessFeedback;
      round: number;
      correct: boolean;
      shouldFinish: boolean;
      matchOver: boolean;
      revision: number;
      playerKeys: string[];
      room?: StoredRoom;
      relayGuess?: StoredRelayGuess;
    }
  | {
      kind: 'duplicate';
      feedback: GuessFeedback;
      relayGuess?: StoredRelayGuess;
      round: number;
      revision: number;
    }
  | { kind: 'error'; code: string; reason?: string; retryAfterMs?: number };

export const DEFAULT_ROOM_MAX_GUESSES = 8;
export const MIN_ROOM_MAX_GUESSES = 2;
export const MAX_ROOM_MAX_GUESSES = 15;
export const DEFAULT_ROOM_GUESS_INTERVAL_MS = 1_500;
export const MIN_ROOM_GUESS_INTERVAL_MS = 0;
export const MAX_ROOM_GUESS_INTERVAL_MS = 10_000;
export const DEFAULT_ROOM_ROUND_DURATION_MS = 120_000;
export const MIN_ROOM_ROUND_DURATION_MS = 10_000;
export const MAX_ROOM_ROUND_DURATION_MS = 600_000;
export const MIN_CLASSIC_ROOM_PLAYERS = 2;
export const MAX_CLASSIC_ROOM_PLAYERS = 8;
export const MAX_RELAY_ROOM_PLAYERS = 4;
export const MAX_RELAY2V2_ROOM_PLAYERS = 4;

export const ROOM_TTL_SECONDS = 6 * 60 * 60;
export const FINISHED_ROOM_TTL_MS = 5 * 60_000;
export const MAX_GLOBAL_ROOMS = 10_000;
export const MAX_ROOMS_PER_IP = 50;
export const ROOM_TARGET_CACHE_LIMIT = 10_000;

export const localRooms = new Map<string, StoredRoom>();
// Shared with the room kernel so the single-instance fallback sees every game's seat.
export const localIdentityRooms = localOccupancy;
export const roomTargetCache = new Map<string, RoomGuessTarget>();

export function cacheRoomTarget(roomId: string, target: RoomGuessTarget): void {
  roomTargetCache.delete(roomId);
  roomTargetCache.set(roomId, target);
  if (roomTargetCache.size > ROOM_TARGET_CACHE_LIMIT) {
    const oldest = roomTargetCache.keys().next().value;
    if (oldest !== undefined) roomTargetCache.delete(oldest);
  }
}

/** Drop a cached target, e.g. after another instance started a rematch round. */
export function forgetRoomGuessTarget(roomId: string): void {
  roomTargetCache.delete(roomId);
}

export function roomKey(id: string) {
  return redisKey(`room:${id}`);
}

export function roomMetaKey(id: string) {
  return redisKey(`room:${id}:meta`);
}

export function roomPlayersKey(id: string) {
  return redisKey(`room:${id}:players`);
}

export function roomGuessesKey(id: string) {
  return redisKey(`room:${id}:guesses`);
}

export function roomEventsKey(id: string) {
  return redisKey(`room:${id}:events`);
}

export function roomSpectatorsKey(id: string) {
  return redisKey(`room:${id}:spectators`);
}

export function identityKey(identity: string) {
  return redisKey(`identity-room:${identity}`);
}

export function stateRedis() {
  const client = redisState();
  if (!client && config.redisRequired) throw new Error('REDIS_UNAVAILABLE');
  return client;
}

export function evalCachedStateScript(
  name: string,
  script: string,
  options: { keys: string[]; arguments: string[] }
): Promise<unknown> {
  return evalStateScript(name, script, options.keys, options.arguments);
}

export function normalizeGuessTimes(value: unknown, guessCount: number): Array<number | null> {
  const times = Array.isArray(value)
    ? value.map((item) => (
      typeof item === 'number' && Number.isFinite(item) && item >= 0
        ? Math.floor(item)
        : null
    ))
    : [];
  if (times.length > guessCount) times.length = guessCount;
  while (times.length < guessCount) times.push(null);
  return times;
}

export function normalizeRoom(room: StoredRoom): StoredRoom {
  if (!Array.isArray(room.players)) room.players = [];
  if (!Array.isArray(room.spectators)) room.spectators = [];
  if (typeof room.allowSpectators !== 'boolean') room.allowSpectators = false;
  if (typeof room.verifiedOnly !== 'boolean') room.verifiedOnly = false;
  if (typeof room.anonymous !== 'boolean') room.anonymous = false;
  if (typeof room.matchmaking !== 'boolean') room.matchmaking = false;
  if (!isRoomGameMode(room.gameMode)) room.gameMode = 'classic';
  const modeDefinition = getRoomGameModeDefinition(room.gameMode);
  if (![1, 3, 5, 7].includes(Number(room.totalRounds))) {
    room.totalRounds = modeDefinition.totalRounds === 'bo' ? room.boType : 3;
  }
  if (modeDefinition.totalRounds === 'bo') room.totalRounds = room.boType;
  const maxPlayersForMode = modeDefinition.maxPlayers;
  if (
    !Number.isInteger(room.maxPlayers)
    || room.maxPlayers < modeDefinition.minPlayers
    || room.maxPlayers > maxPlayersForMode
  ) room.maxPlayers = modeDefinition.minPlayers;
  if (room.matchmaking) room.maxPlayers = 2;
  if (room.gameMode === 'relay2v2') room.maxPlayers = modeDefinition.maxPlayers;
  room.currentTurnKey ??= null;
  if (!Number.isInteger(room.relaySolvedRounds) || room.relaySolvedRounds < 0) room.relaySolvedRounds = 0;
  if (!Array.isArray(room.relayGuesses)) room.relayGuesses = [];
  if (room.relayGuesses.length > 15) room.relayGuesses = room.relayGuesses.slice(-15);
  room.teamScores = room.teamScores && typeof room.teamScores === 'object'
    ? { a: Number(room.teamScores.a) || 0, b: Number(room.teamScores.b) || 0 }
    : { a: 0, b: 0 };
  room.teamTurnKeys = room.teamTurnKeys && typeof room.teamTurnKeys === 'object'
    ? { a: room.teamTurnKeys.a ?? null, b: room.teamTurnKeys.b ?? null }
    : { a: null, b: null };
  room.teamGuesses = room.teamGuesses && typeof room.teamGuesses === 'object'
    ? { a: Array.isArray(room.teamGuesses.a) ? room.teamGuesses.a : [], b: Array.isArray(room.teamGuesses.b) ? room.teamGuesses.b : [] }
    : { a: [], b: [] };
  room.teamLastGuessAt = room.teamLastGuessAt && typeof room.teamLastGuessAt === 'object'
    ? { a: room.teamLastGuessAt.a ?? null, b: room.teamLastGuessAt.b ?? null }
    : { a: null, b: null };
  room.teamExhausted = room.teamExhausted && typeof room.teamExhausted === 'object'
    ? { a: Boolean(room.teamExhausted.a), b: Boolean(room.teamExhausted.b) }
    : { a: false, b: false };
  if (
    !Number.isInteger(room.maxGuesses)
    || room.maxGuesses < MIN_ROOM_MAX_GUESSES
    || room.maxGuesses > MAX_ROOM_MAX_GUESSES
  ) room.maxGuesses = DEFAULT_ROOM_MAX_GUESSES;
  if (
    !Number.isInteger(room.guessIntervalMs)
    || room.guessIntervalMs < MIN_ROOM_GUESS_INTERVAL_MS
    || room.guessIntervalMs > MAX_ROOM_GUESS_INTERVAL_MS
  ) room.guessIntervalMs = DEFAULT_ROOM_GUESS_INTERVAL_MS;
  if (
    !Number.isInteger(room.roundDurationMs)
    || room.roundDurationMs < MIN_ROOM_ROUND_DURATION_MS
    || room.roundDurationMs > MAX_ROOM_ROUND_DURATION_MS
  ) room.roundDurationMs = DEFAULT_ROOM_ROUND_DURATION_MS;
  room.readyCheckEndsAt ??= null;
  if (typeof room.rematchAllowed !== 'boolean') room.rematchAllowed = false;
  room.rematchInviterKey ??= null;
  if (!Array.isArray(room.rematchAcceptedKeys)) room.rematchAcceptedKeys = [];
  if (!Array.isArray(room.rematchRequiredKeys)) room.rematchRequiredKeys = [];
  room.eventResults ??= {};
  if (Object.values(room.eventResults).some((value) => typeof value !== 'number')) {
    room.eventResults = {};
  }
  room.roundResult ??= null;
  room.matchResult ??= null;
  if (room.matchResult) {
    room.matchResult.forfeitedKey ??= null;
    const rawWinnerKeys = (room.matchResult as { winnerKeys?: unknown }).winnerKeys;
    const parsedWinnerKeys = typeof rawWinnerKeys === 'string'
      ? (() => {
          try { return JSON.parse(rawWinnerKeys); } catch { return []; }
        })()
      : rawWinnerKeys;
    room.matchResult.winnerKeys = Array.isArray(parsedWinnerKeys)
      ? parsedWinnerKeys.filter((key): key is string => typeof key === 'string' && key.length > 0)
      : [];
  }
  if (!Array.isArray(room.reports)) room.reports = [];
  if (room.reports.length > 2) room.reports = room.reports.slice(-2);
  if (!Array.isArray(room.replayRounds)) room.replayRounds = [];
  if (room.replayRounds.length > 30) room.replayRounds = room.replayRounds.slice(-30);
  for (const round of room.replayRounds) {
    const guessesByPlayer = round.guessesByPlayer && typeof round.guessesByPlayer === 'object'
      ? round.guessesByPlayer
      : {};
    const storedTimes = round.guessTimesByPlayer && typeof round.guessTimesByPlayer === 'object'
      ? round.guessTimesByPlayer
      : {};
    round.guessTimesByPlayer = Object.fromEntries(
      Object.entries(guessesByPlayer).map(([key, guesses]) => [
        key,
        normalizeGuessTimes(storedTimes[key], Array.isArray(guesses) ? guesses.length : 0),
      ])
    );
  }
  room.revision ??= 0;
  for (const player of room.players) {
    if (!Array.isArray(player.guesses)) player.guesses = [];
    player.guessTimes = normalizeGuessTimes(player.guessTimes, player.guesses.length);
    player.lastGuessAt ??= null;
    player.skipped ??= false;
    player.eliminated ??= false;
    player.eliminationReason ??= null;
    player.team ??= null;
  }
  for (const spectator of room.spectators) {
    spectator.connected ??= true;
    spectator.disconnectDeadline ??= null;
  }
  return room;
}
