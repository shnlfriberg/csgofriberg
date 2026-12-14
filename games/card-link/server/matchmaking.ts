import type { Knex } from "knex";
import { identityKeys } from "./claims";
import type { Variant } from "@friberg/card-link-core";
import { isPg, withShareLock } from '../../../server/src/db/dialect';
import { db } from "../../../server/src/db/knex";
import { HttpError } from "../../../server/src/middleware/common";
import { assertRankedEligible } from "../../../server/src/services/matchmakingRestriction";
import { recordMatchWait } from '../../../server/src/services/trafficMetrics';
import { activeGraph, loadGraph } from "./graphs";
import { createMatchIn } from "./matches";
import { transaction } from "./transaction";
import type { Owner } from "./types";
import { activeReservation, clearEndedReservations, pendingRanked } from './reservations';
import { requireScene, sceneFlags } from './operations';
import { randomUUID } from 'crypto';
import { foreignOccupancy } from '../../../server/src/rooms/kernel/occupancy';
import { identityChannel } from '../../../server/src/rooms/kernel/broadcast';
import { getKernelIo } from '../../../server/src/rooms/kernel/registry';
import { onCommit } from './transaction';

/** Seated in a classic or 图寻 room: ranked queueing would break the one-seat rule. */
async function assertFreeSeat(owner: Owner) {
  const occupied = await foreignOccupancy(owner.key, 'card-link');
  if (occupied) {
    await db('card_queue').where({ identity_key: owner.key }).delete();
    throw new HttpError(409, 'CARD_ALREADY_PLAYING', { occupied });
  }
}
// Clients heartbeat every 5 s; the pairing itself is pushed (room-kernel:found).
export const QUEUE_LEASE_MS = 15_000;
type QueuedOwner = Owner & { heartbeatAt?: number; ticket?: string };
export async function requireRanked(
  owner: Owner,
  reader: Knex | Knex.Transaction = db,
) {
  return assertRankedEligible(owner, reader);
}
// Dedicated matchmaking lock (separate from card_catalog) so 2 instances never double-pair.
const CARD_QUEUE_LOCK_ID = 84729102;
export async function queueMatch(owner: Owner, variant: Variant) {
  try {
    await requireRanked(owner);
  } catch (e) {
    await db("card_queue").where({ identity_key: owner.key }).delete();
    throw e;
  }
  await assertFreeSeat(owner);
  let g = await activeGraph();
  return transaction(async (trx) => {
    if (isPg(trx)) {
      await trx.raw('SELECT pg_advisory_xact_lock(?)', [CARD_QUEUE_LOCK_ID]);
    }
    const catQuery = withShareLock(trx, trx('card_catalog').where({ id: 1 }));
    const catalog = await catQuery.first();
    if (!catalog) throw new HttpError(503, 'CARD_NOT_READY');
    if (g.data.version !== catalog.graph_version)
      g = await loadGraph(catalog.graph_version, trx);
    await requireRanked(owner, trx);
    const keys = await identityKeys(owner, trx);
    await clearEndedReservations(trx, keys);
    const playing = await activeReservation(trx, keys);
    if (playing) return { id: String(playing.match_id) };
    requireScene(catalog, 'ranked');
    if (await pendingRanked(trx, keys, variant)) throw new HttpError(409, 'CARD_SETTLEMENT_PENDING');
    const now = Date.now();
    await trx("card_queue")
      .where("queued_at", "<", now - 120000)
      .delete();
    const candidates = await trx("card_queue")
      .where({ variant })
      .whereNot({ identity_key: owner.key })
      .orderBy("queued_at")
      .limit(30);
    const others = candidates.map((row) => JSON.parse(row.payload) as QueuedOwner);
    const userIds = [...new Set(others.map((o) => o.userId).filter((id): id is number => id != null))];
    const [users, claims] = await Promise.all([
      userIds.length ? trx('users').whereIn('id', userIds) : Promise.resolve([]),
      userIds.length ? trx('card_claims').whereIn('user_id', userIds).select('user_id', 'guest_key') : Promise.resolve([]),
    ]);
    const usersById = new Map(users.map((u) => [Number(u.id), u]));
    const claimsByUserId = new Map<number, string[]>();
    for (const c of claims) {
      const uid = Number(c.user_id);
      const list = claimsByUserId.get(uid) ?? [];
      list.push(String(c.guest_key));
      claimsByUserId.set(uid, list);
    }
    const keysFor = (o: QueuedOwner) =>
      o.userId ? [o.key, ...(claimsByUserId.get(o.userId) ?? []).map((gk) => `g:${gk}`)] : [o.key];
    const allOtherKeys = [...new Set(others.flatMap(keysFor))];
    const [activeRows, pendingRows] = allOtherKeys.length
      ? await Promise.all([
          trx('card_reservations as r')
            .join('card_matches as m', 'm.id', 'r.match_id')
            .whereIn('r.identity_key', allOtherKeys)
            .whereIn('m.status', ['waiting', 'preparing', 'playing', 'roundOver'])
            .select('r.identity_key'),
          trx('card_seats as s')
            .join('card_matches as m', 'm.id', 's.match_id')
            .leftJoin('card_results as r', 'r.match_id', 'm.id')
            .whereIn('s.identity_key', allOtherKeys)
            .where({ 'm.scene': 'ranked', 'm.variant': variant, 'm.status': 'finished' })
            .whereNull('r.match_id')
            .select('s.identity_key'),
        ])
      : [[], []];
    const activeKeySet = new Set(activeRows.map((r) => String(r.identity_key)));
    const pendingKeySet = new Set(pendingRows.map((r) => String(r.identity_key)));
    const invalidKeys: string[] = [];
    let matched: QueuedOwner | null = null;
    for (const other of others) {
      const user = other.userId ? usersById.get(other.userId) : undefined;
      const otherKeys = keysFor(other);
      if (
        !other.heartbeatAt || other.heartbeatAt <= now - QUEUE_LEASE_MS ||
        !user?.email ||
        !user?.email_verified_at ||
        user.banned_at ||
        user.matchmaking_restricted ||
        otherKeys.some((k) => activeKeySet.has(k) || pendingKeySet.has(k)) ||
        // Redis-only check (classic/图寻 seats): safe inside this transaction.
        (await foreignOccupancy(other.key, 'card-link'))
      ) {
        invalidKeys.push(other.key);
        continue;
      }
      matched = other;
      break;
    }
    if (invalidKeys.length) {
      await trx("card_queue").whereIn("identity_key", invalidKeys).delete();
    }
    if (matched) {
      const m = await createMatchIn(
        trx,
        [{ key: matched.key, userId: matched.userId, name: matched.name }, owner],
        "ranked",
        variant,
        "normal",
        180,
        g,
      );
      await trx("card_queue")
        .whereIn("identity_key", [owner.key, matched.key])
        .delete();
      // Push the pairing to the waiting player instead of relying on heartbeat polling.
      const queuedAt = Number(candidates.find(row => row.identity_key === matched.key)?.queued_at);
      onCommit(trx, () => {
        recordMatchWait('card-link', queuedAt);
        getKernelIo()?.to(identityChannel(matched!.key)).emit('room-kernel:found', { game: 'card-link', roomId: m.id });
      });
      return { id: m.id };
    }
    const old = await trx("card_queue")
      .where({ identity_key: owner.key })
      .first();
    const ticket = old ? (JSON.parse(old.payload) as QueuedOwner).ticket ?? randomUUID() : randomUUID();
    if (!old)
      await trx("card_queue").insert({
        identity_key: owner.key,
        variant,
        queued_at: Date.now(),
        payload: JSON.stringify({ ...owner, ticket, heartbeatAt: Date.now() }),
      });
    else if (old.variant !== variant)
      throw new HttpError(409, "CARD_ALREADY_QUEUED");
    else await trx('card_queue').where({ identity_key: owner.key })
      .update({ payload: JSON.stringify({ ...owner, ticket, heartbeatAt: Date.now() }) });
    return { queued: true, ticket };
  });
}
export async function heartbeatQueue(owner: Owner, ticket: string) {
  await requireRanked(owner);
  // Heartbeats only touch the caller's own queue row: no global catalog lock.
  return transaction(async trx => {
    const catalog = await trx('card_catalog').where({ id: 1 }).first();
    const keys = await identityKeys(owner, trx);
    const playing = await activeReservation(trx, keys);
    if (playing) return { id: String(playing.match_id), queued: false };
    const row = await trx('card_queue').where({ identity_key: owner.key }).first();
    if (!row) return { queued: false };
    const queued: QueuedOwner = JSON.parse(row.payload);
    if (queued.ticket !== ticket) return { queued: false };
    if (!catalog.enabled || !sceneFlags(catalog).ranked || await pendingRanked(trx, keys, row.variant)) {
      await trx('card_queue').where({ identity_key: owner.key }).delete();
      return { queued: false };
    }
    if (!queued.heartbeatAt || queued.heartbeatAt <= Date.now() - QUEUE_LEASE_MS || Number(row.queued_at) <= Date.now() - 120000) {
      await trx('card_queue').where({ identity_key: owner.key }).delete();
      return { queued: false };
    }
    const updated = await trx('card_queue').where({ identity_key: owner.key, payload: row.payload })
      .update({ payload: JSON.stringify({ ...queued, heartbeatAt: Date.now() }) });
    if (!updated) {
      const current = await activeReservation(trx, keys);
      return current ? { id: String(current.match_id), queued: false } : { queued: false };
    }
    return { queued: true, ticket };
  });
}
export async function cancelQueue(owner: Owner, ticket?: string) {
  return transaction(async (trx) => {
    const row = await trx('card_queue').where({ identity_key: owner.key }).first();
    if (!ticket || (row && JSON.parse(row.payload).ticket === ticket))
      await trx("card_queue").where({ identity_key: owner.key }).delete();
    const current = await activeReservation(trx, await identityKeys(owner, trx));
    return current ? { id: String(current.match_id) } : { queued: false };
  });
}
