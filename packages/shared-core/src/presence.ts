export interface PresenceModes {
  classicSingle: number;
  classicDaily: number;
  turtleSoup: number;
  classicRooms: number;
  relayRooms: number;
  relay2v2Rooms: number;
  locationDaily: number;
  locationRandom: number;
  locationRooms: number;
  timelinePractice: number;
  timelineDaily: number;
  timelineFriend: number;
  gridPractice: number;
  gridDaily: number;
  chainSolo: number;
  chainRooms: number;
  cardSingle: number;
  cardDaily: number;
  cardFriend: number;
  cardRanked: number;
}

/**
 * Wire-compatible mode counts: core modes are always present while newer game
 * families remain optional during rolling updates.
 */
export type PresenceStatsModes = Omit<
  PresenceModes,
  'timelinePractice' | 'timelineDaily' | 'timelineFriend' | 'gridPractice' | 'gridDaily' | 'chainSolo' | 'chainRooms'
> &
  Partial<
    Pick<
      PresenceModes,
      'timelinePractice' | 'timelineDaily' | 'timelineFriend' | 'gridPractice' | 'gridDaily' | 'chainSolo' | 'chainRooms'
    >
  >;

export interface PresenceStats {
  onlineUsers: number;
  multiplayerRooms: number;
  singleGames: number;
  modes?: PresenceStatsModes;
  updatedAt: number;
}
