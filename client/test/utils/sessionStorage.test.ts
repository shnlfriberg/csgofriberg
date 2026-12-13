import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearAllGameSessionStorage,
  readSession,
  removeSession,
  writeSession,
} from '../../src/utils/sessionStorage';
import { occupiedPath } from '../../src/api/roomKernel';
import { GAME_MODES } from '../../src/modes/registry';

describe('sessionStorage isolation utilities', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('reads, writes, and removes keys safely', () => {
    expect(readSession('tuxun:v3:guest:random')).toBeNull();
    writeSession('tuxun:v3:guest:random', 'game-123');
    expect(readSession('tuxun:v3:guest:random')).toBe('game-123');
    removeSession('tuxun:v3:guest:random');
    expect(readSession('tuxun:v3:guest:random')).toBeNull();
  });

  it('clears tuxun: and all registered game session prefixes while preserving unrelated keys', () => {
    writeSession('tuxun:v3:42:random', 'solo-game-id');
    writeSession('tuxun:v2:42:daily:normal:2026-12-13', 'daily-game-id');
    writeSession('tuxun:v2:42:daily:normal:2026-12-13:pending', '{"round":1}');
    writeSession('card-room:42', 'card-room-id');
    writeSession('card-pending:42:match-1', '{"requestId":"r1"}');
    writeSession('location:room:42', 'loc-room-id');
    writeSession('timeline:room:42', 'tl-room-id');
    writeSession('chain:room:42', 'chain-room-id');
    writeSession('grid:selection:42', '1');
    writeSession('csgofriberg_soup_session_42_normal', '{}');
    writeSession('friberg:session:42:classic', '{}');
    writeSession('unrelated-ui-pref', 'keep-me');

    clearAllGameSessionStorage();

    expect(readSession('tuxun:v3:42:random')).toBeNull();
    expect(readSession('tuxun:v2:42:daily:normal:2026-12-13')).toBeNull();
    expect(readSession('tuxun:v2:42:daily:normal:2026-12-13:pending')).toBeNull();
    expect(readSession('card-room:42')).toBeNull();
    expect(readSession('card-pending:42:match-1')).toBeNull();
    expect(readSession('location:room:42')).toBeNull();
    expect(readSession('timeline:room:42')).toBeNull();
    expect(readSession('chain:room:42')).toBeNull();
    expect(readSession('grid:selection:42')).toBeNull();
    expect(readSession('csgofriberg_soup_session_42_normal')).toBeNull();
    expect(readSession('friberg:session:42:classic')).toBeNull();
    expect(readSession('unrelated-ui-pref')).toBe('keep-me');
  });

  it('persists card-link occupied roomId under card-room:<userId|guest>', () => {
    const pathForUser = occupiedPath({ game: 'card-link', roomId: 'room-abc' }, 7);
    expect(pathForUser).toBe('/entertainment/card-link');
    expect(readSession('card-room:7')).toBe('room-abc');

    const pathForGuest = occupiedPath({ game: 'card-link', roomId: 'room-guest' }, null);
    expect(pathForGuest).toBe('/entertainment/card-link');
    expect(readSession('card-room:guest')).toBe('room-guest');
  });

  it('round-trips every registered room key for users and guests and clears both', () => {
    for (const { roomKernel } of GAME_MODES) {
      if (!roomKernel?.sessionRoomKey) continue;
      for (const userId of [7, null]) {
        const roomId = `${roomKernel.gameId}-${userId}`;
        occupiedPath({ game: roomKernel.gameId, roomId }, userId);
        expect(readSession(roomKernel.sessionRoomKey(userId))).toBe(roomId);
      }
      expect(roomKernel.sessionRoomKey(7)).not.toBe(roomKernel.sessionRoomKey(null));
      clearAllGameSessionStorage();
      expect(readSession(roomKernel.sessionRoomKey(7))).toBeNull();
      expect(readSession(roomKernel.sessionRoomKey(null))).toBeNull();
    }
  });
});
