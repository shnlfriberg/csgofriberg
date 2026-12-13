import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../../src/config';
import {
  createSlottedPracticeStore,
  releaseRedisCode,
  reserveRedisCode,
  setBoundedEntry,
  type FallbackValueEntry,
  type SlottedPracticeState,
} from '../../src/services/activeStore';
import { NUMERIC_ROOM_CODE_PATTERN, randomNumericRoomCode } from '../../src/rooms/kernel/codes';

interface SamplePracticeState extends SlottedPracticeState {
  mode: string;
  score: number;
}

describe('activeStore primitives', () => {
  const originalRedisRequired = config.redisRequired;

  beforeEach(() => {
    config.redisRequired = false;
  });

  afterEach(() => {
    config.redisRequired = originalRedisRequired;
  });

  it('setBoundedEntry evicts expired entries before live entries, then oldest live entry', () => {
    const store = new Map<string, { value: string; expiresAt: number }>();
    const now = 10_000;

    setBoundedEntry(store, 'a', { value: '1', expiresAt: now + 5_000 }, now, 3);
    setBoundedEntry(store, 'b', { value: '2', expiresAt: now - 1 }, now, 3);
    setBoundedEntry(store, 'c', { value: '3', expiresAt: now + 5_000 }, now, 3);

    // At capacity (3): inserting 'd' should evict expired 'b' first, keeping 'a' and 'c'.
    setBoundedEntry(store, 'd', { value: '4', expiresAt: now + 5_000 }, now, 3);
    expect([...store.keys()]).toEqual(['a', 'c', 'd']);

    // Updating 'a' refreshes its recency, so inserting 'e' evicts oldest live key 'c'.
    setBoundedEntry(store, 'a', { value: '1b', expiresAt: now + 5_000 }, now, 3);
    setBoundedEntry(store, 'e', { value: '5', expiresAt: now + 5_000 }, now, 3);
    expect([...store.keys()]).toEqual(['d', 'a', 'e']);
    expect(store.get('a')?.value).toBe('1b');
  });

  it('createSlottedPracticeStore handles fallback CRUD, closed receipts, conditional delete, and expiry', async () => {
    const store = createSlottedPracticeStore<
      SamplePracticeState,
      string,
      Pick<SamplePracticeState, 'id' | 'owner' | 'mode'>
    >({
      presenceKey: () => 'test:presence',
      gameKey: (id) => `test:game:${id}`,
      slotKey: (owner, mode) => `test:slot:${owner}:${mode}`,
      slotIdFromState: (s) => s.mode,
      slotIdFromDeleteTarget: (s) => s.mode,
      closedReceiptTtlSeconds: 1800,
      defaultUpdateSlot: false,
    });

    const now = Date.now();
    const g1: SamplePracticeState = {
      id: 'g-1',
      owner: 'g:p1',
      mode: 'normal',
      score: 10,
      expiresAt: now + 120_000,
    };
    const g2: SamplePracticeState = {
      id: 'g-2',
      owner: 'g:p1',
      mode: 'normal',
      score: 20,
      expiresAt: now + 240_000,
    };

    // Save without updateSlot does not populate slot.
    await store.saveGame(g1);
    expect(await store.readGame('g-1')).toEqual(g1);
    expect(await store.readSlot('g:p1', 'normal')).toBeNull();
    expect(await store.countActive(now)).toBe(1);

    // Save with updateSlot populates slot.
    await store.saveGame(g1, { updateSlot: true });
    expect(await store.readSlot('g:p1', 'normal')).toBe('g-1');

    // Overwrite slot with g2, then deleting g1 must NOT clear g2's slot.
    await store.saveGame(g2, { updateSlot: true });
    expect(await store.readSlot('g:p1', 'normal')).toBe('g-2');
    expect(await store.countActive(now)).toBe(2);

    await store.deleteGame({ id: 'g-1', owner: 'g:p1', mode: 'normal' });
    expect(await store.readGame('g-1')).toBeNull();
    expect(await store.readSlot('g:p1', 'normal')).toBe('g-2');
    expect(await store.countActive(now)).toBe(1);

    // Closed receipt stays readable, is excluded from countActive, and does not overwrite slot.
    const closedReceipt: SamplePracticeState = {
      ...g2,
      id: 'g-closed',
      closed: true,
      expiresAt: now - 1000,
    };
    await store.saveGame(closedReceipt, { updateSlot: true });
    expect(await store.readGame('g-closed')).toEqual(closedReceipt);
    expect(await store.readSlot('g:p1', 'normal')).toBe('g-2');
    expect(await store.countActive(now)).toBe(1);

    // Expiring past g2's deadline removes g2 and its matching slot, while keeping closed receipt within receipt TTL.
    await store.expireGames(now + 300_000);
    expect(await store.readGame('g-2')).toBeNull();
    expect(await store.readSlot('g:p1', 'normal')).toBeNull();
    expect(await store.readGame('g-closed')).toEqual(closedReceipt);
    expect(await store.countActive(now + 300_000)).toBe(0);
  });

  it('reserveRedisCode and releaseRedisCode enforce ownership and expiry in fallback mode', async () => {
    const codes = new Map<string, FallbackValueEntry>();
    const now = 50_000;

    expect(await reserveRedisCode('k:00042', 'room-1', 60, codes, '00042', now)).toBe(true);
    expect(await reserveRedisCode('k:00042', 'room-2', 60, codes, '00042', now + 1_000)).toBe(false);

    // Wrong owner cannot release.
    await releaseRedisCode('k:00042', 'room-2', codes, '00042');
    expect(codes.get('00042')?.value).toBe('room-1');

    // Correct owner releases.
    await releaseRedisCode('k:00042', 'room-1', codes, '00042');
    expect(codes.has('00042')).toBe(false);

    // Re-reserving after expiry succeeds.
    expect(await reserveRedisCode('k:00042', 'room-1', 60, codes, '00042', now)).toBe(true);
    expect(await reserveRedisCode('k:00042', 'room-2', 60, codes, '00042', now + 61_000)).toBe(true);
    expect(codes.get('00042')?.value).toBe('room-2');
  });

  it('randomNumericRoomCode generates zero-padded numeric codes', () => {
    for (let i = 0; i < 20; i++) {
      expect(randomNumericRoomCode()).toMatch(NUMERIC_ROOM_CODE_PATTERN);
    }
    expect(randomNumericRoomCode(8)).toMatch(/^\d{8}$/);
    expect(randomNumericRoomCode(0)).toBe('');
  });
});
