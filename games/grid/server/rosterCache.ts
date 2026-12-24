import { deserialize, serialize } from 'node:v8';
import type { Difficulty, Group } from './rules';

const TTL_MS = 60_000;
const MAX_POOL_BYTES = 1024 * 1024;

export type PreparedRoster = {
  pool: Group[];
  rosterHash: string;
  payload?: string;
  publish?: () => void;
};

type Slot = {
  key: string;
  createdAt: number;
  pending?: Promise<PreparedRoster>;
  ready?: { rosterHash: string; data: Buffer };
};

export function createRosterCache() {
  const slots = new Map<Difficulty, Slot>();
  let builds = 0;
  let hits = 0;
  let coalesced = 0;
  let evictions = 0;
  let oversized = 0;

  function remove(level: Difficulty) {
    if (slots.get(level)?.ready) evictions++;
    slots.delete(level);
  }

  function prune(now: number) {
    for (const [level, slot] of slots) {
      if (now < slot.createdAt || now - slot.createdAt >= TTL_MS) remove(level);
    }
  }

  async function load(level: Difficulty, key: string, build: () => Promise<PreparedRoster>): Promise<PreparedRoster> {
    const now = Date.now();
    prune(now);
    const current = slots.get(level);
    if (current?.key === key) {
      if (current.ready) {
        hits++;
        return { rosterHash: current.ready.rosterHash, pool: deserialize(current.ready.data) };
      }
      if (current.pending) {
        coalesced++;
        return current.pending;
      }
    }
    remove(level);
    const slot: Slot = { key, createdAt: now };
    slots.set(level, slot);
    builds++;
    slot.pending = build().then((roster) => {
      const data = serialize(roster.pool);
      if (data.byteLength > MAX_POOL_BYTES) {
        oversized++;
        return roster;
      }
      const ready = { rosterHash: roster.rosterHash, data };
      const publish = () => {
        if (slots.get(level) === slot && Date.now() - now < TTL_MS) slot.ready = ready;
      };
      return { ...roster, publish };
    }).finally(() => {
      delete slot.pending;
    });
    return slot.pending;
  }

  function stats() {
    prune(Date.now());
    let entries = 0;
    let bytes = 0;
    for (const { ready } of slots.values()) {
      if (!ready) continue;
      entries++;
      bytes += ready.data.byteLength;
    }
    return { entries, bytes, builds, hits, coalesced, evictions, oversized };
  }

  function clear() {
    for (const level of slots.keys()) remove(level);
  }

  return { load, stats, clear };
}
