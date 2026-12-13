import { matchOwner, identityKeys } from "./claims";
import { shanghaiDay as today } from '../../../server/src/services/shanghaiDay';
import { voteRematch, rematchUnanimous } from '../../../server/src/rooms/rematch';
import { resolveOccupancy } from '../../../server/src/rooms/kernel/occupancy';
import { randomBytes, randomInt, randomUUID } from "crypto";
import type { Knex } from "knex";
import {
  applyCommand,
  createRound,
  recoverRound,
  stopRound,
  RuleError,
  type Command,
  type Difficulty,
  type Scene,
  type Variant,
} from "@friberg/card-link-core";
import { isPg, withShareLock } from '../../../server/src/db/dialect';
import { db } from "../../../server/src/db/knex";
import { HttpError } from "../../../server/src/middleware/common";
import { activeGraph, loadGraph, selectQuestions } from "./graphs";
import { transaction, lockRow, receipt } from "./transaction";
import { matchView, seatPatch } from "./views";
import type { Match, Owner, Seat, SeatRow } from "./types";
import { needsExpiryPolicy, nextShanghaiMidnight, singleDueAt, singleScene, SOLO_IDLE_MS } from './expiry';
import { activeReservation, clearEndedReservations } from './reservations';
import { requireScene } from './operations';
import { measured, observe } from './metrics';
import { performance } from 'node:perf_hooks';
import { onlineCardPlayers, CARD_DISCONNECT_MS } from './presence';
import { cardSchedules, claimCardSeats, isMultiplayer, releaseCardSeatsAfterCommit, scheduleAfterCommit, wakeSettlement } from './kernel';
import { onCommit } from './transaction';
export type GraphLoaded = Awaited<ReturnType<typeof loadGraph>>;
/**
 * Exact next deadline: the phase deadline and, for multiplayer rooms, the
 * earliest disconnect grace. Presence changes arrive as kernel events, so rooms
 * are no longer re-inspected every two seconds.
 */
export function scheduledAt(m: Match) {
  if (singleScene(m) || ['finished', 'cancelled'].includes(m.status)) return m.dueAt;
  const at = Math.min(m.dueAt ?? Infinity, m.graceAt ?? Infinity);
  return Number.isFinite(at) ? at : null;
}
/** Seats parsed once per row payload (rows are rewritten through saveSeat). */
const parsedSeats = new WeakMap<SeatRow, { raw: string; seat: Seat }>();
export function seatOf(row: SeatRow): Seat {
  const cached = parsedSeats.get(row);
  if (cached && cached.raw === row.payload) return cached.seat;
  const seat = JSON.parse(row.payload) as Seat;
  parsedSeats.set(row, { raw: row.payload, seat });
  return seat;
}
const MATCH_GRAPH_VERSION_CACHE_MAX = 512;
const matchGraphVersionCache = new Map<string, string>();
function cacheMatchGraphVersion(id: string, version: string | undefined): void {
  if (!version) return;
  matchGraphVersionCache.delete(id);
  matchGraphVersionCache.set(id, version);
  if (matchGraphVersionCache.size > MATCH_GRAPH_VERSION_CACHE_MAX) {
    const oldest = matchGraphVersionCache.keys().next().value;
    if (oldest !== undefined) matchGraphVersionCache.delete(oldest);
  }
}
function cachedMatchGraphVersion(id: string): string | undefined {
  const version = matchGraphVersionCache.get(id);
  if (version === undefined) return undefined;
  matchGraphVersionCache.delete(id);
  matchGraphVersionCache.set(id, version);
  return version;
}
export async function matchMeta(
  id: string,
): Promise<{ scene: Scene; status: Match["status"]; variant: Variant }> {
  const row = await db("card_matches")
    .where({ id })
    .first("scene", "status", "variant");
  if (!row) throw new HttpError(404, "CARD_MATCH_NOT_FOUND");
  return {
    scene: row.scene as Scene,
    status: row.status as Match["status"],
    variant: row.variant as Variant,
  };
}
export async function matchGraphVersion(id: string): Promise<string> {
  const cached = cachedMatchGraphVersion(id);
  if (cached) return cached;
  return (await getMatch(id)).questions[0].graphVersion;
}
export { today };
export async function getMatch(id: string) {
  const row = await db("card_matches").where({ id }).first();
  if (!row) throw new HttpError(404, "CARD_MATCH_NOT_FOUND");
  const m = JSON.parse(row.payload) as Match;
  cacheMatchGraphVersion(id, m.questions[0]?.graphVersion);
  return m;
}
export async function saveMatch(trx: Knex.Transaction, m: Match) {
  await trx("card_matches")
    .where({ id: m.id })
    .update({
      status: m.status,
      revision: m.revision,
      due_at: scheduledAt(m),
      payload: JSON.stringify(m),
    });
  scheduleAfterCommit(trx, m.id, () => scheduledAt(m));
}
export async function saveSeat(trx: Knex.Transaction, row: SeatRow, s: Seat) {
  const changed = await trx("card_seats")
    .where({
      match_id: row.match_id,
      identity_key: row.identity_key,
      revision: row.revision,
    })
    .update({ revision: Number(row.revision) + 1, payload: JSON.stringify(s) });
  if (changed !== 1) throw new HttpError(409, "CARD_VERSION_CONFLICT");
  row.revision = Number(row.revision) + 1;
  row.payload = JSON.stringify(s);
}
export async function rowsFor(
  trx: Knex | Knex.Transaction,
  id: string,
): Promise<SeatRow[]> {
  return trx("card_seats").where({ match_id: id }).orderBy("identity_key");
}
export async function reserve(trx: Knex.Transaction, owner: Owner, id: string) {
  const keys = await identityKeys(owner, trx);
  await clearEndedReservations(trx, keys);
  const old = await activeReservation(trx, keys);
  if (old && old.match_id !== id)
    throw new HttpError(409, "CARD_ALREADY_PLAYING");
  await trx("card_reservations")
    .insert({ identity_key: owner.key, match_id: id })
    .onConflict("identity_key")
    .ignore();
}
export async function insertSeat(
  trx: Knex.Transaction,
  m: Match,
  o: Owner,
  g: GraphLoaded,
) {
  if (isMultiplayer(m)) await claimCardSeats(trx, m.id, [o.key]);
  const s: Seat = {
    owner: o,
    ready: false,
    retired: false,
    current:
      m.status === "playing"
        ? createRound(
            g.index,
            m.questions[0],
            m.variant,
            randomInt(1, 0xffffffff),
            m.createdAt,
            m.duration === 0 ? null : m.duration,
          )
        : null,
    results: [],
  };
  await trx("card_seats").insert({
    match_id: m.id,
    identity_key: o.key,
    revision: 0,
    payload: JSON.stringify(s),
  });
}
export async function createMatchIn(
  trx: Knex.Transaction,
  owners: Owner[],
  scene: Scene,
  variant: Variant,
  difficulty: Difficulty,
  duration: number,
  g: GraphLoaded,
  options: { dailyPractice?: boolean; now?: number } = {},
) {
  const now = options.now ?? Date.now(),
    day = scene === "daily" ? today(now) : null;
  let questions = selectQuestions(
    g,
    difficulty,
    ["friend", "ranked"].includes(scene) ? 3 : 1,
  );
  if (day) {
    let old = await trx("card_daily").where({ day, variant }).first();
    if (!old) {
      await trx("card_daily")
        .insert({
          day,
          variant,
          payload: JSON.stringify(questions),
        })
        .onConflict(["day", "variant"])
        .ignore();
      old = await trx("card_daily").where({ day, variant }).first();
    }
    if (old) questions = JSON.parse(old.payload);
  }
  const matchGraph =
    questions[0].graphVersion === g.data.version
      ? g
      : await loadGraph(questions[0].graphVersion, trx);
  const m: Match = {
    id: randomUUID(),
    code:
      scene === "friend" ? randomBytes(4).toString("hex").toUpperCase() : null,
    host: owners[0].key,
    scene,
    variant,
    difficulty,
    status:
      ["friend", "ranked"].includes(scene)
        ? "waiting"
        : "playing",
    revision: 0,
    round: 0,
    questions,
    duration: scene === 'daily' ? 0 : duration,
    dueAt:
      scene === "friend"
        ? now + 1800000
        : scene === "ranked"
          ? now + CARD_DISCONNECT_MS
          : scene === "practice" && duration === 0
            ? null
            : now + duration * 1000,
    day,
    ...(options.dailyPractice ? { dailyPractice: true } : {}),
    createdAt: now,
    rulesVersion: 1,
  };
  if (singleScene(m)) {
    m.expiresAt = scene === 'daily' ? nextShanghaiMidnight(day!) : now + SOLO_IDLE_MS;
    m.dueAt = singleDueAt(m);
  }
  await trx("card_matches").insert({
    id: m.id,
    code: m.code,
    scene,
    variant,
    status: m.status,
    revision: 0,
    due_at: scheduledAt(m),
    payload: JSON.stringify(m),
  });
  scheduleAfterCommit(trx, m.id, () => scheduledAt(m));
  onCommit(trx, () => cacheMatchGraphVersion(m.id, m.questions[0]?.graphVersion));
  if (day && !m.dailyPractice)
    await trx("card_daily_attempts").insert({
      day,
      variant,
      identity_key: owners[0].key,
      match_id: m.id,
    });
  for (const o of owners) {
    if (["friend", "ranked"].includes(scene)) await reserve(trx, o, m.id);
    await insertSeat(trx, m, o, matchGraph);
  }
  return m;
}
/**
 * Active 单人 (practice) matches seated by these identities, most recently
 * active first. SQL stays authoritative: this is how any device or tab finds the
 * practice match to resume, like classic single-player games. A retired seat or
 * a passed deadline is not resumable (the scheduler settles it).
 */
export async function activePracticeMatches(
  conn: Knex | Knex.Transaction,
  keys: string[],
  now = Date.now(),
): Promise<Match[]> {
  if (!keys.length) return [];
  const rows = await conn('card_seats as s')
    .join('card_matches as m', 'm.id', 's.match_id')
    .whereIn('s.identity_key', keys)
    .where({ 'm.scene': 'practice', 'm.status': 'playing' })
    .where((query) => query.whereNull('m.due_at').orWhere('m.due_at', '>', now))
    .select('m.payload', 's.payload as seat');
  return rows
    .map((row) => ({ m: JSON.parse(row.payload) as Match, seat: JSON.parse(row.seat) as Seat }))
    .filter(({ seat }) => !seat.retired)
    .sort((a, b) => (b.m.expiresAt ?? b.m.createdAt) - (a.m.expiresAt ?? a.m.createdAt))
    .map(({ m }) => m);
}
export async function createMatch(
  owner: Owner,
  scene: "practice" | "daily" | "friend",
  variant: Variant,
  difficulty: Difficulty,
  duration: number,
  /**
   * Idempotency key of this create. `null` is only accepted together with
   * `resume`: the single-player API resumes the active game instead, which
   * makes a repeated start idempotent without storing a receipt per click.
   */
  requestId: string | null,
  options: { resume?: boolean } = {},
) {
  if (requestId === null && !(options.resume && scene === 'practice'))
    throw new HttpError(400, 'VALIDATION_FAILED');
  const catalog = await db("card_catalog").where({ id: 1 }).first();
  if (!catalog?.graph_version) throw new HttpError(503, "CARD_NOT_READY");
  let g = await loadGraph(catalog.graph_version);
  if (scene === "daily") {
    const daily = await db("card_daily")
      .where({ day: today(), variant })
      .first();
    if (daily) g = await loadGraph(JSON.parse(daily.payload)[0].graphVersion);
  }
  return transaction(async (trx) => {
    const catQuery = withShareLock(trx, trx("card_catalog").where({ id: 1 }));
    const currentCatalog = await catQuery.first();
    if (!currentCatalog) throw new HttpError(503, "CARD_NOT_READY");
    const create = async () => {
        const now = Date.now(), day = today(now);
        let dailyPractice = false;
        if (scene === "daily") {
          const previous = await trx("card_daily_attempts")
            .where({ day, variant, identity_key: owner.key })
            .first();
          if (previous) {
            const original = await lockRow(trx, 'card_matches', { id: previous.match_id });
            if (!['finished', 'cancelled'].includes(original.status))
              return { id: String(previous.match_id) };
            dailyPractice = true;
            // The initial-attempt pointer is only a resume anchor, not a ranking
            // eligibility gate. Keep every result immutable. Repeated clicks,
            // tabs and guest claims resume the same still-active daily practice.
            const active = await trx('card_seats as s')
              .join('card_matches as m', 'm.id', 's.match_id')
              .whereIn('s.identity_key', await identityKeys(owner, trx))
              .where({ 'm.scene': 'daily', 'm.variant': variant, 'm.status': 'playing' })
              .select('m.id', 'm.payload');
            const resumed = active.find(row => {
              const match: Match = JSON.parse(row.payload);
              return match.day === day && match.dailyPractice === true &&
                match.dueAt !== null && match.dueAt > now;
            });
            if (resumed) return { id: String(resumed.id) };
          }
        }
        if (options.resume && scene === 'practice') {
          // Like classic single-player games: one active game per identity,
          // difficulty and hand mode, so another tab, device or a repeated start
          // continues it. The time limit applies only to a newly created game.
          const resumed = (await activePracticeMatches(trx, await identityKeys(owner, trx), now))
            .find((m) => m.variant === variant && m.difficulty === difficulty);
          if (resumed) return { id: resumed.id };
        }
        requireScene(currentCatalog, scene);
        // Publication and game creation share the catalog lock. A preload may
        // have raced publication; daily questions keep their already pinned graph.
        if (
          scene !== "daily" &&
          g.data.version !== currentCatalog.graph_version
        )
          g = await loadGraph(currentCatalog.graph_version, trx);
        const m = await createMatchIn(
          trx,
          [owner],
          scene,
          variant,
          scene === "daily" ? "normal" : difficulty,
          scene === "daily" ? 0 : duration,
          g,
          { dailyPractice, now },
        );
        return { id: m.id };
    };
    return requestId === null
      ? create()
      : receipt(trx, `create:${owner.key}`, requestId, { scene, variant, difficulty, duration }, create);
  });
}
/** Consistent read-only snapshot (no row lock: reads never block commands). */
export async function readSnapshot(id: string) {
  const read = async (trx: Knex.Transaction) => {
    const row = await trx("card_matches").where({ id }).first();
    if (!row) throw new HttpError(404, "CARD_MATCH_NOT_FOUND");
    const m = JSON.parse(row.payload) as Match;
    cacheMatchGraphVersion(id, m.questions[0]?.graphVersion);
    return {
      m,
      rows: await rowsFor(trx, id),
    };
  };
  return isPg(db)
    ? db.transaction(read, { isolationLevel: 'repeatable read' })
    : db.transaction(read);
}
/** Whether a read must first apply a passed deadline (pure; no presence RPC). */
export function needsAdvance(m: Match, rows: SeatRow[], now = Date.now()): boolean {
  if (singleScene(m) || ['finished', 'cancelled'].includes(m.status)) return false;
  if (m.dueAt !== null && now >= m.dueAt) return true;
  return rows.some((row) => {
    const seat = seatOf(row);
    return !seat.retired && seat.disconnectAt != null && seat.disconnectAt <= now;
  });
}
export async function readView(id: string, owner: Owner) {
  owner = await matchOwner(id, owner);
  let { m, rows } = await readSnapshot(id);
  if (!rows.some((r) => r.identity_key === owner.key))
    throw new HttpError(403, "FORBIDDEN");
  if (needsAdvance(m, rows)) {
    await advanceById(id);
    ({ m, rows } = await readSnapshot(id));
    if (!rows.some(r => r.identity_key === owner.key)) throw new HttpError(403, 'CARD_ROOM_UNAVAILABLE');
  }
  const g = await loadGraph(m.questions[0].graphVersion);
  const seat: Seat = JSON.parse(rows.find(r => r.identity_key === owner.key)!.payload);
  const recover = m.status === 'playing' && m.variant === 'limited' && !seat.retired && seat.current &&
    (m.dueAt === null || m.dueAt > Date.now()) && recoverRound(g.index, m.questions[m.round], seat.current);
  if (recover || (singleScene(m) && m.status === 'playing' &&
      (needsExpiryPolicy(m) || (m.dueAt !== null && Date.now() >= m.dueAt)))) {
    await advanceById(id, recover ? owner.key : undefined);
    ({ m, rows } = await readSnapshot(id));
  }
  return matchView(m, rows, owner.key, g);
}
async function seatKeys(trx: Knex.Transaction, id: string): Promise<string[]> {
  return (await trx('card_seats').where({ match_id: id }).select('identity_key')).map((row) => String(row.identity_key));
}
async function finish(trx: Knex.Transaction, m: Match, now: number) {
  m.status = "finished";
  m.dueAt = null;
  m.graceAt = null;
  m.revision++;
  await saveMatch(trx, m);
  await trx('card_reservations').where({ match_id: m.id }).delete();
  if (isMultiplayer(m)) releaseCardSeatsAfterCommit(trx, m.id, await seatKeys(trx, m.id));
  onCommit(trx, () => wakeSettlement(m.id));
  await trx("card_outbox")
    .insert({ match_id: m.id, attempts: 0, due_at: now })
    .onConflict("match_id")
    .ignore();
}
async function cancelMatch(trx: Knex.Transaction, m: Match) {
  m.status = 'cancelled';
  m.dueAt = null;
  m.graceAt = null;
  m.revision++;
  await saveMatch(trx, m);
  await trx('card_reservations').where({ match_id: m.id }).delete();
  if (isMultiplayer(m)) releaseCardSeatsAfterCommit(trx, m.id, await seatKeys(trx, m.id));
}

/**
 * Apply presence to seats. `online` is read from the kernel presence registry
 * *before* the transaction (never an RPC under the row lock); without it only
 * graces that already passed are applied, using the persisted flags.
 */
async function syncConnections(trx: Knex.Transaction, m: Match, rows: SeatRow[], now: number, online?: Set<string> | null) {
  const expired: SeatRow[] = [];
  for (const row of rows) {
    const s: Seat = JSON.parse(row.payload);
    if (s.retired) continue;
    // An expired lease cannot be revived by a late reconnect, including when
    // the scheduler has not visited the room yet.
    if (s.disconnectAt != null && s.disconnectAt <= now) {
      s.retired = true;
      s.connected = false;
      if (s.current) stopRound(s.current, Math.min(now, m.dueAt ?? now));
      s.disconnectAt = null;
      expired.push(row);
      await saveSeat(trx, row, s);
    } else if (!online) {
      continue;
    } else if (online.has(row.identity_key)) {
      // An unset flag already reads as online; only real changes bump the seat revision.
      if (s.connected === false || s.disconnectAt != null) {
        s.connected = true;
        s.disconnectAt = null;
        await saveSeat(trx, row, s);
      }
    } else if (s.connected !== false || s.disconnectAt == null) {
      s.connected = false;
      s.disconnectAt = now + CARD_DISCONNECT_MS;
      await saveSeat(trx, row, s);
    }
  }
  const grace = rows.reduce<number | null>((earliest, row) => {
    const seat = seatOf(row);
    if (seat.retired || seat.disconnectAt == null) return earliest;
    return earliest === null ? seat.disconnectAt : Math.min(earliest, seat.disconnectAt);
  }, null);
  if ((m.graceAt ?? null) !== grace) {
    m.graceAt = grace;
    await saveMatch(trx, m);
  }
  if (!expired.length) return;
  if (m.status === 'waiting') {
    if (m.scene === 'ranked') { await cancelMatch(trx, m); return; }
    for (const row of expired) {
      await trx('card_seats').where({ match_id: m.id, identity_key: row.identity_key }).delete();
      await trx('card_reservations').where({ match_id: m.id, identity_key: row.identity_key }).delete();
      releaseCardSeatsAfterCommit(trx, m.id, [String(row.identity_key)]);
      rows.splice(rows.indexOf(row), 1);
    }
    if (!rows.length) { await cancelMatch(trx, m); return; }
    if (!rows.some(r => r.identity_key === m.host)) m.host = rows[0].identity_key;
    m.revision++;
    await saveMatch(trx, m);
  } else if (m.scene === 'ranked') {
    for (const row of rows) {
      const s: Seat = JSON.parse(row.payload);
      if (s.current) {
        stopRound(s.current, Math.min(now, m.dueAt ?? now));
        s.results[m.round] = s.current.best;
      }
      await saveSeat(trx, row, s);
    }
    await finish(trx, m, now);
  }
}
export async function advance(
  trx: Knex.Transaction,
  m: Match,
  rows: SeatRow[],
  g: GraphLoaded,
  now: number,
  online?: Set<string> | null,
) {
  if (["finished", "cancelled"].includes(m.status)) return;
  if (!singleScene(m)) {
    await syncConnections(trx, m, rows, now, online);
    if (['finished', 'cancelled'].includes(m.status)) return;
  }
  if (needsExpiryPolicy(m)) {
    // Legacy games have no last-action timestamp: grant one idle grace window
    // instead of guessing activity from creation time. Finished scores stay immutable.
    m.expiresAt = m.scene === 'daily'
      ? nextShanghaiMidnight(m.day!) : now + SOLO_IDLE_MS;
    if (m.scene === 'daily') {
      m.duration = 0;
      for (const row of rows) {
        const seat: Seat = JSON.parse(row.payload);
        if (seat.current) seat.current.deadline = null;
        await saveSeat(trx, row, seat);
      }
    }
    m.dueAt = singleDueAt(m);
    m.revision++;
    await saveMatch(trx, m);
  }
  if (m.status === "waiting") {
    if (m.dueAt !== null && now >= m.dueAt) {
      await cancelMatch(trx, m);
    } else if (m.scene === 'ranked' && rows.length === 2 && rows.every(r => {
      const s: Seat = JSON.parse(r.payload);
      return s.ready && !s.retired && s.connected !== false;
    })) {
      m.status = 'preparing';
      m.dueAt = now + 3000;
      m.revision++;
      await saveMatch(trx, m);
    }
    return;
  }
  if (
    rows.length &&
    rows.every((r) => (JSON.parse(r.payload) as Seat).retired)
  ) {
    for (const row of rows) {
      const s: Seat = JSON.parse(row.payload);
      if (s.current) s.results[m.round] = s.current.best;
      await saveSeat(trx, row, s);
    }
    await finish(trx, m, now);
    return;
  }
  if (m.status === "preparing" && m.dueAt !== null && now >= m.dueAt) {
    const start = m.dueAt;
    m.status = "playing";
    m.dueAt = start + m.duration * 1000;
    m.revision++;
    for (const row of rows) {
      const s: Seat = JSON.parse(row.payload);
      s.current = createRound(
        g.index,
        m.questions[m.round],
        m.variant,
        randomInt(1, 0xffffffff),
        start,
        m.duration,
      );
      if (s.retired) stopRound(s.current, start);
      await saveSeat(trx, row, s);
    }
    await saveMatch(trx, m);
  }
  if (
    m.status === "playing" &&
    ((m.dueAt !== null && now >= m.dueAt) ||
      rows.every((r) => (JSON.parse(r.payload) as Seat).current?.locked))
  ) {
    for (const row of rows) {
      const s: Seat = JSON.parse(row.payload);
      if (s.current) {
        stopRound(s.current, Math.min(now, m.dueAt ?? now));
        s.results[m.round] = s.current.best;
      } else s.results[m.round] = null;
      await saveSeat(trx, row, s);
    }
    if (m.round + 1 >= m.questions.length) await finish(trx, m, now);
    else {
      m.status = "roundOver";
      m.dueAt = now + 8000;
      m.revision++;
      await saveMatch(trx, m);
    }
  }
  if (m.status === "roundOver" && m.dueAt !== null && now >= m.dueAt) {
    m.round++;
    for (const row of rows) {
      const s: Seat = JSON.parse(row.payload);
      s.current = null;
      await saveSeat(trx, row, s);
    }
    m.status = "preparing";
    m.dueAt = now + 3000;
    m.revision++;
    await saveMatch(trx, m);
  }
}
async function executeCommand(
  id: string,
  owner: Owner,
  input: {
    requestId: string;
    revision: number;
    phaseRevision: number;
    command: Command;
  },
  options: { compact?: boolean } = {},
) {
  const g = await loadGraph(await matchGraphVersion(id));
  return transaction(async (trx) => {
    const row = await lockRow(trx, "card_matches", { id });
    if (!row) {
      matchGraphVersionCache.delete(id);
      throw new HttpError(404, "CARD_MATCH_NOT_FOUND");
    }
    const m: Match = JSON.parse(row.payload);
    const rows = await rowsFor(trx, id);
    const seatRow = rows.find((r) => r.identity_key === owner.key);
    if (!seatRow) throw new HttpError(403, "FORBIDDEN");
    return receipt(
      trx,
      `command:${id}:${owner.key}`,
      input.requestId,
      input,
      async () => {
        if (m.status !== "playing")
          throw new HttpError(409, "CARD_ROUND_LOCKED");
        // Check the authoritative expiry under the row lock, even if the worker
        // has not settled this room yet. Late commands must never renew a room.
        const now = Date.now();
        const cutoff = needsExpiryPolicy(m) && m.scene === 'daily'
          ? nextShanghaiMidnight(m.day!) : m.dueAt;
        if (cutoff !== null && now >= cutoff)
          throw new HttpError(409, 'CARD_TIME_EXPIRED');
        if (
          Number(seatRow.revision) !== input.revision ||
          m.revision !== input.phaseRevision
        )
          throw new HttpError(409, "CARD_VERSION_CONFLICT");
        const s: Seat = JSON.parse(seatRow.payload);
        if (s.retired || !s.current || (s.disconnectAt != null && s.disconnectAt <= now))
          throw new HttpError(409, "CARD_ROUND_LOCKED");
        const oldBoard = s.current.board;
        if (needsExpiryPolicy(m) && m.scene === 'daily') s.current.deadline = null;
        const oldRefreshes = s.current.refreshes;
        const oldExhausted = s.current.exhausted;
        const began = performance.now();
        try {
          s.current = applyCommand(
            g.index,
            m.questions[m.round],
            m.variant,
            s.current,
            input.command,
            now,
          );
          if (s.current.refreshes > oldRefreshes || (!oldExhausted && s.current.exhausted)) {
            observe('recovery_command_ms', performance.now() - began);
            observe(s.current.exhausted ? 'recovery_exhausted' : 'recovery_success');
          }
        } catch (e) {
          if (e instanceof RuleError) throw new HttpError(409, e.code);
          throw e;
        } finally { observe('engine_ms', performance.now() - began); }
        await saveSeat(trx, seatRow, s);
        if (needsExpiryPolicy(m)) {
          m.revision++;
          m.expiresAt = m.scene === 'daily' ? nextShanghaiMidnight(m.day!) : now + SOLO_IDLE_MS;
          if (m.scene === 'daily') m.duration = 0;
        }
        if (m.scene === 'practice' && (input.command.type !== 'reorder' ||
            oldBoard.some((id, index) => id !== s.current!.board[index]))) {
          m.expiresAt = now + SOLO_IDLE_MS;
        }
        if (singleScene(m)) {
          m.dueAt = singleDueAt(m);
          await saveMatch(trx, m);
        }
        await advance(trx, m, rows, g, now);
        const view = matchView(m, rows, owner.key, g);
        // The receipt keeps the first response shape; a retry from the other
        // protocol gets that shape and clients accept both.
        return options.compact && view.phaseRevision === input.phaseRevision
          ? seatPatch(view, input.revision)
          : view;
      },
    );
  });
}
export async function commandMatch(...[id, owner, input, options]: Parameters<typeof executeCommand>) {
  return commandForSeat(id, await matchOwner(id, owner), input, options);
}

export async function commandForSeat(...args: Parameters<typeof executeCommand>) {
  return measured('command_ms', async () => {
    try { return await executeCommand(...args); }
    catch (error) {
      observe('command_failure');
      if (error instanceof HttpError && error.code === 'CARD_VERSION_CONFLICT') observe('version_conflict');
      throw error;
    }
  });
}
export async function joinMatch(code: string, owner: Owner) {
  const row = await db("card_matches").where({ code }).first();
  if (!row) throw new HttpError(404, "CARD_MATCH_NOT_FOUND");
  const old: Match = JSON.parse(row.payload);
  cacheMatchGraphVersion(old.id, old.questions[0]?.graphVersion);
  owner = await matchOwner(old.id, owner);
  const g = await loadGraph(old.questions[0].graphVersion);
  return transaction(async (trx) => {
    const row = await lockRow(trx, "card_matches", { id: old.id });
    const m: Match = JSON.parse(row.payload);
    const rows = await rowsFor(trx, m.id);
    if (rows.some((r) => r.identity_key === owner.key)) return { id: m.id };
    if (m.status !== "waiting" || rows.length >= 8 || Date.now() >= m.dueAt!)
      throw new HttpError(409, "CARD_ROOM_UNAVAILABLE");
    await reserve(trx, owner, m.id);
    await insertSeat(trx, m, owner, g);
    m.revision++;
    await saveMatch(trx, m);
    return { id: m.id };
  });
}
export async function controlMatch(
  id: string,
  owner: Owner,
  action: "ready" | "start" | "leave",
  requestId: string,
) {
  owner = await matchOwner(id, owner);
  const g = await loadGraph(await matchGraphVersion(id));
  return transaction(async (trx) => {
    const raw = await lockRow(trx, "card_matches", { id });
    if (!raw) {
      matchGraphVersionCache.delete(id);
      throw new HttpError(404, "CARD_MATCH_NOT_FOUND");
    }
    const m: Match = JSON.parse(raw.payload);
    const rows = await rowsFor(trx, id),
      row = rows.find((r) => r.identity_key === owner.key);
    if (!row) throw new HttpError(403, "FORBIDDEN");
    await advance(trx, m, rows, g, Date.now());
    return receipt(
      trx,
      `control:${id}:${owner.key}`,
      requestId,
      { action },
      async () => {
        const s: Seat = JSON.parse(row.payload);
        if (action === 'leave' && m.status === 'finished' && isMultiplayer(m) && !m.rematch?.nextId) {
          const votes = m.rematch ?? { acceptedKeys: [], requiredKeys: rows.filter(row => !seatOf(row).retired && seatOf(row).connected !== false).map(row => row.identity_key) };
          m.rematch = { ...votes,
            leftKeys: [...new Set([...(votes.leftKeys ?? []), owner.key])],
            acceptedKeys: votes.acceptedKeys.filter(key => key !== owner.key),
            requiredKeys: votes.requiredKeys.filter(key => key !== owner.key),
          };
          m.revision++;
          await saveMatch(trx, m);
        }
        if (action === "ready") {
          if (m.status !== "waiting" || s.retired || s.connected === false)
            throw new HttpError(409, "CARD_ROUND_LOCKED");
          s.ready = !s.ready;
          await saveSeat(trx, row, s);
          if (m.scene === 'ranked') await advance(trx, m, rows, g, Date.now());
        }
        if (action === "start") {
          if (m.host !== owner.key) throw new HttpError(403, "FORBIDDEN");
          if (
            m.status !== "waiting" ||
            rows.length < 2 ||
            rows.some((r) => { const s: Seat = JSON.parse(r.payload); return !s.ready || s.retired || s.connected === false; })
          )
            throw new HttpError(409, "CARD_NOT_ALL_READY");
          m.status = "preparing";
          m.dueAt = Date.now() + 3000;
          m.revision++;
          await saveMatch(trx, m);
        }
        if (
          action === "leave" &&
          !["finished", "cancelled"].includes(m.status)
        ) {
          s.retired = true;
          if (s.current) stopRound(s.current, Math.min(Date.now(), m.dueAt ?? Date.now()));
          await saveSeat(trx, row, s);
          if (m.status === "waiting") {
            if (m.scene === 'ranked') {
              await cancelMatch(trx, m);
              return { id };
            }
            await trx("card_seats")
              .where({ match_id: id, identity_key: owner.key })
              .delete();
            await trx("card_reservations")
              .where({ identity_key: owner.key, match_id: id })
              .delete();
            releaseCardSeatsAfterCommit(trx, id, [owner.key]);
            const rest = rows.filter((r) => r !== row);
            if (!rest.length) {
              m.status = "cancelled";
              m.dueAt = null;
              m.graceAt = null;
            } else if (m.host === owner.key) m.host = rest[0].identity_key;
            m.revision++;
            await saveMatch(trx, m);
          } else if (m.scene === "ranked") {
            for (const r of rows) {
              const p: Seat = JSON.parse(r.payload);
              if (p.current) {
                stopRound(p.current, Math.min(Date.now(), m.dueAt ?? Date.now()));
                p.results[m.round] = p.current.best;
              }
              await saveSeat(trx, r, p);
            }
            await finish(trx, m, Date.now());
          } else await advance(trx, m, rows, g, Date.now());
        }
        return { id };
      },
    );
  });
}
export async function rematchMatch(id: string, owner: Owner | null, wanted?: boolean, requestId?: string) {
  if (owner) owner = await matchOwner(id, owner);
  const snapshot = await readSnapshot(id);
  const online = await onlineCardPlayers(snapshot.m, snapshot.rows);
  // Resolve before the SQL transaction: another game's adapter may read SQL.
  const occupied = new Map(await Promise.all(snapshot.rows.map(async row => [row.identity_key, await resolveOccupancy(row.identity_key)] as const)));
  return transaction(async trx => {
    const raw = await lockRow(trx, 'card_matches', { id });
    if (!raw) throw new HttpError(404, 'CARD_MATCH_NOT_FOUND');
    const m: Match = JSON.parse(raw.payload);
    const rows = await rowsFor(trx, id);
    const self = owner && rows.find(row => row.identity_key === owner.key);
    if (owner && !self) throw new HttpError(403, 'FORBIDDEN');
    onCommit(trx, async () => {
      const member = `rematch|${id}|0`;
      if (m.status === 'finished' && m.rematch?.acceptedKeys.length && !m.rematch.nextId)
        await cardSchedules.add(member, Date.now() + 2_000);
      else await cardSchedules.remove(member);
    });
    const work = async () => {
      if (!owner && (m.status !== 'finished' || !m.rematch?.acceptedKeys.length || m.rematch.nextId)) return { id };
      if (m.status !== 'finished' || !isMultiplayer(m) || (self && seatOf(self).retired) || (owner && m.rematch?.leftKeys?.includes(owner.key)))
        throw new HttpError(409, 'REMATCH_NOT_AVAILABLE');
      if (m.rematch?.nextId) return { id, nextId: owner && m.rematch.acceptedKeys.includes(owner.key) ? m.rematch.nextId : undefined };
      const candidates = rows.map(seatOf).filter(seat => !seat.retired &&
        (online ? online.has(seat.owner.key) : seat.connected !== false) &&
        (!occupied.get(seat.owner.key) || (occupied.get(seat.owner.key)?.game === 'card-link' && occupied.get(seat.owner.key)?.roomId === id)));
      const keys = candidates.map(seat => seat.owner.key).filter(key => !m.rematch?.leftKeys?.includes(key));
      if (owner && ((wanted && keys.length < 2) || !keys.includes(owner.key))) throw new HttpError(409, 'REMATCH_NOT_AVAILABLE');
      const previous = JSON.stringify(m.rematch);
      m.rematch = voteRematch(m.rematch, keys, owner?.key, wanted);
      if (rematchUnanimous(m.rematch)) {
        const catQuery = withShareLock(trx, trx('card_catalog').where({ id: 1 }));
        const catalog = await catQuery.first();
        requireScene(catalog ?? {}, 'friend');
        const g = await loadGraph(catalog.graph_version, trx);
        const owners = candidates.filter(seat => keys.includes(seat.owner.key)).map(seat => seat.owner);
        owners.sort((a, b) => Number(b.key === m.host) - Number(a.key === m.host));
        const next = await createMatchIn(trx, owners, 'friend', m.variant, m.difficulty, m.duration, g);
        const seats = await rowsFor(trx, next.id);
        for (const row of seats) await saveSeat(trx, row, { ...seatOf(row), ready: true });
        next.status = 'preparing';
        next.dueAt = Date.now() + 3000;
        next.revision++;
        await saveMatch(trx, next);
        m.rematch.nextId = next.id;
      }
      if (JSON.stringify(m.rematch) !== previous) {
        m.revision++;
        await saveMatch(trx, m);
      }
      return { id, nextId: m.rematch.nextId };
    };
    return owner ? receipt(trx, `rematch:${id}:${owner.key}`, requestId!, { wanted }, work) : work();
  });
}

export async function advanceById(id: string, repairKey?: string, options: { presence?: boolean } = {}) {
  const before = await getMatch(id),
    g = await loadGraph(before.questions[0].graphVersion);
  // Presence is read from the kernel registry before taking the row lock.
  const online = options.presence && !singleScene(before) && !['finished', 'cancelled'].includes(before.status)
    ? await onlineCardPlayers(before, await rowsFor(db, id))
    : undefined;
  return transaction(async (trx) => {
    const row = await lockRow(trx, "card_matches", { id });
    const m: Match = JSON.parse(row.payload);
    const rows = await rowsFor(trx, id);
    const now = Date.now();
    if (repairKey && m.status === 'playing' && m.variant === 'limited' &&
        (m.dueAt === null || now < m.dueAt)) {
      const seatRow = rows.find(r => r.identity_key === repairKey);
      if (seatRow) {
        const seat: Seat = JSON.parse(seatRow.payload);
        if (!seat.retired && seat.current) {
          const recovered = recoverRound(g.index, m.questions[m.round], seat.current, now);
          if (recovered) { seat.current = recovered; await saveSeat(trx, seatRow, seat); }
        }
      }
    }
    await advance(trx, m, rows, g, now, online);
    // A due inspection that changed nothing still needs its next deadline.
    if (!['finished', 'cancelled'].includes(m.status) && (row.due_at == null || Number(row.due_at) <= now)) {
      const next = scheduledAt(m);
      if (next !== (row.due_at == null ? null : Number(row.due_at))) await trx('card_matches').where({ id }).update({ due_at: next });
      scheduleAfterCommit(trx, id, () => next);
    }
    return m;
  });
}
