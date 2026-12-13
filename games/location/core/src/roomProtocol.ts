import type { CompactRoundResult } from './soloProtocol.js';
import type { Guess, MapDefinition, RoomView } from './types.js';

/**
 * 图寻 multiplayer protocol v2 on the room kernel. Compared with the full
 * RoomView it omits the map catalogue after the first view and replaces the two
 * MapDefinitions embedded in every round result by ids.
 */
export const LOCATION_ROOM_PROTOCOL = 2 as const;

export interface CompactRoomResult {
  key: string;
  name: string;
  rounds: CompactRoundResult[];
}

export interface RoomViewV2 extends Omit<RoomView, 'maps' | 'results'> {
  protocol: 2;
  /** Present only when the client does not already hold this catalogue. */
  maps?: MapDefinition[];
  mapsHash: string | null;
  results: CompactRoomResult[];
}

/** Public sections of one committed revision (never another seat's guess). */
export interface RoomPatchSectionsV2 {
  rematch?: RoomView['rematch'];
  status?: RoomView['status'];
  round?: number;
  startsAt?: number | null;
  endsAt?: number | null;
  nextAt?: number | null;
  question?: RoomView['question'];
  host?: string;
  players?: RoomView['players'];
  /** Rounds revealed in this revision, appended to each player's results. */
  resultsAppend?: Array<{ key: string; round: CompactRoundResult }>;
  maps?: MapDefinition[];
  mapsHash?: string | null;
  /** Every seat's private guess was reset (new round). */
  clearMyGuess?: true;
}

export interface RoomPatchV2 {
  game: 'location';
  roomId: string;
  base: number;
  rev: number;
  serverNow: number;
  sections: RoomPatchSectionsV2;
}

export interface RoomPrivatePatchV2 {
  game: 'location';
  roomId: string;
  rev: number;
  private: { myGuess: Guess | null };
}
