export type * from '@friberg/location-core';
import type { RoomState as CoreRoomState } from '@friberg/location-core';

/** Server room state: the shared core shape plus room-kernel bookkeeping. */
export interface RoomState extends CoreRoomState {
  /** Stable hash of `maps`, set when the game starts (room protocol v2). */
  mapsHash?: string | null;
  /** Identities with a page still on protocol v1 (opened before the upgrade). */
  v1Seats?: string[];
  /** Epoch ms deadline for automatic rematch polling after a game finishes. */
  rematchUntil?: number;
}
