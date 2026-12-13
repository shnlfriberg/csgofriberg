/**
 * Room kernel wire protocol shared by every multiplayer game across server and client
 * (classic guessing rooms, 图寻 rooms, 卡牌连接 matches, 时间线好友房 and CS 接龙 rooms).
 *
 * Only transport-level shapes live here; game views and private state stay in
 * each game's module.
 */

export type GameId = 'classic' | 'location' | 'card-link' | 'timeline-sort' | 'cs-chain';

export const GAME_IDS: readonly GameId[] = ['classic', 'location', 'card-link', 'timeline-sort', 'cs-chain'];

export function isGameId(value: unknown): value is GameId {
  return typeof value === 'string' && (GAME_IDS as readonly string[]).includes(value);
}

export interface OccupancySummary {
  status: string;
  round?: number;
  /** Short code shown to people (card-link uses its invite code). */
  code?: string;
}

/** Where an identity currently holds its single site-wide multiplayer seat. */
export interface OccupancyRef {
  game: GameId;
  roomId: string;
  role?: 'player' | 'spectator';
  summary?: OccupancySummary | null;
}

/**
 * Extra fields attached to an "already in another room" error. Every game keeps
 * its historical error code (ALREADY_IN_ROOM, LOCATION_ALREADY_IN_ROOM,
 * CARD_ALREADY_PLAYING) so older pages still show a translated message.
 */
export interface OccupiedDetails {
  occupied: OccupancyRef & { summary?: OccupancySummary | null };
}

export type OccupancyConflict = OccupiedDetails;

/** Public room patch: sent once to the room channel for every committed revision. */
export interface KernelPatch<Sections = Record<string, unknown>> {
  game: GameId;
  roomId: string;
  /** Revision the patch applies to. */
  base: number;
  /** Revision after the patch (always base + 1). */
  rev: number;
  serverNow: number;
  sections: Sections;
}

/** Seat-private patch for the same revision (for example the viewer's own guess). */
export interface KernelPrivatePatch<Private = Record<string, unknown>> {
  game: GameId;
  roomId: string;
  rev: number;
  private: Private;
}

/** Pushed to a queued identity when matchmaking paired it into a room. */
export interface KernelFound {
  game: GameId;
  roomId: string;
}

export type RoomKernelFoundEvent = KernelFound;

export const KERNEL_EVENTS = {
  hello: 'room-kernel:hello',
  patch: 'room-kernel:patch',
  privatePatch: 'room-kernel:private',
  found: 'room-kernel:found',
} as const;
