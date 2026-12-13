/**
 * Room kernel wire protocol shared by every multiplayer game on the server
 * (classic guessing rooms, 图寻 rooms, 卡牌连接 matches, 时间线好友房 and CS 接龙 rooms).
 *
 * Canonical definitions live in `@friberg/shared-core` and are re-exported here.
 */

export {
  GAME_IDS,
  KERNEL_EVENTS,
  isGameId,
  type GameId,
  type KernelFound,
  type KernelPatch,
  type KernelPrivatePatch,
  type OccupancyConflict,
  type OccupancyRef,
  type OccupancySummary,
  type OccupiedDetails,
  type RoomKernelFoundEvent,
} from '@friberg/shared-core';
