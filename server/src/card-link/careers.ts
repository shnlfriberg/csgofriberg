import { randomUUID } from "crypto";
import type { Knex } from 'knex';
import { z } from "zod";
import { db } from "../db/knex";
import { HttpError } from "../middleware/common";
import { lockRow, onCommit, receipt, transaction } from "./transaction";
import { normalizeTeamHistory, recordDepartures } from "../services/teamHistory";
import { invalidatePlayerCache } from "../services/playerCache";
import { mergeCareer, requiresCareerReview } from "./careerSync";
import { tenureProjection } from "./careerProjection";
import { observedSpells } from "./careerObservation";
import { shanghaiDay } from '../services/shanghaiDay';
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (v) =>
      !Number.isNaN(Date.parse(v)) &&
      new Date(v).toISOString().slice(0, 10) === v,
  );
const sourceUrl = z
  .string()
  .url()
  .max(500)
  .refine((v) => ["http:", "https:"].includes(new URL(v).protocol));
export const sourceTenureSchema = z
  .object({
    teamId: z.string().min(1).max(180),
    team: z.string().min(1).max(120),
    game: z.enum(["csgo", "cs2"]),
    start: date.nullable(),
    end: date.nullable(),
    precision: z.enum(["day", "month", "year", "unknown"]),
    status: z.enum([
      "active",
      "loan",
      "inactive",
      "staff",
      "trial",
      "standin",
      "unknown",
    ]),
    rawDates: z.string().max(300),
    source: sourceUrl,
    verified: z.boolean().default(false),
  })
  .strict();
export const tenureSchema = sourceTenureSchema.extend({
  sourceSnapshot: sourceTenureSchema.optional(),
  manual: z.object({
    fields: z.array(z.enum(["teamId", "team", "game", "start", "end", "precision", "status", "rawDates", "source", "verified"])).min(1).max(10),
    source: sourceUrl,
    checkedAt: date,
    note: z.string().max(2000),
  }).strict().optional(),
}).strict();
export const careerSchema = z
  .object({
    personKey: z.string().min(1).max(180),
    page: sourceUrl,
    sourceRevision: z.string().max(100),
    observedAt: date,
    aliases: z.array(z.string().min(1).max(64)).max(30),
    tenures: z.array(tenureSchema).max(250),
    locked: z.boolean().default(false),
    syncWarnings: z.array(z.string().max(500)).max(500).optional(),
  })
  .strict();
export type Career = z.infer<typeof careerSchema>;
export const hasReversedExactDates = (career: Career) => career.tenures.some(t =>
  t.status !== 'staff' && t.precision === 'day' && t.start !== null && t.end !== null && t.start > t.end);
export const careerSubmissionSchema = z
  .object({
    playerId: z.number().int().positive(),
    expectedRevision: z.number().int().nonnegative(),
    observationOnly: z.literal(true).optional(),
    career: careerSchema,
  })
  .strict();
export async function submitCareer(
  input: z.infer<typeof careerSubmissionSchema>,
  source: string,
  requestId: string,
) {
  return transaction(async (trx) => {
    await lockRow(trx, "card_catalog", { id: 1 });
    return receipt(trx, `career:${source}`, requestId, input, async () => {
      // Reject before the review fallback. A clock error is not evidence of a transfer.
      if (input.career.observedAt > shanghaiDay())
        throw new HttpError(422, 'CAREER_FUTURE_OBSERVATION');
      if (!(await trx("players").where({ id: input.playerId }).first()))
        throw new HttpError(404, "PLAYER_NOT_FOUND");
      const current = await trx("card_careers")
        .where({ player_id: input.playerId })
        .first();
      const previous: Career | null = current ? careerSchema.parse(JSON.parse(current.payload)) : null;
      const lastSeen = current?.observation ? JSON.parse(current.observation).observedAt : previous?.observedAt;
      if (input.observationOnly) {
        if (!previous || Number(current.revision) !== input.expectedRevision)
          throw new HttpError(409, 'CARD_VERSION_CONFLICT');
        const proof = observedSpells(previous, careerSchema.parse(input.career));
        if (proof && proof.observedAt > lastSeen) {
          await trx('card_careers').where({player_id:input.playerId}).update({observation:JSON.stringify(proof)});
          await trx('card_catalog').where({id:1}).increment('revision', 1);
          return {id:'', status:'observed'};
        }
        if (proof) return {id:'', status:'unchanged'};
        // A source change, protected end or newly locked career uses the ordinary review path.
      }
      const admin = source.startsWith("admin:");
      const merged = mergeCareer(previous, careerSchema.parse(input.career), admin);
      const id = randomUUID(),
        conflict =
          Number(current?.revision ?? 0) !== input.expectedRevision ||
          (!admin && previous && input.career.observedAt < lastSeen) ||
          (previous?.locked && !admin) || merged.conflict || hasReversedExactDates(merged.career);
      const staffRows = (c: Career | null) => c?.tenures.filter(t => t.status === 'staff') ?? [];
      const staffChanged = JSON.stringify(staffRows(previous)) !== JSON.stringify(staffRows(input.career));
      if (!requiresCareerReview(previous, merged) && (!conflict || staffChanged && !hasReversedExactDates(merged.career)))
        return { id: "", status: "unchanged" };
      await trx("card_career_reviews").insert({
        id,
        player_id: input.playerId,
        expected_revision: input.expectedRevision,
        payload: JSON.stringify(merged.career),
        status: conflict ? "conflict" : "pending",
        source,
        created_at: Date.now(),
      });
      return { id, status: conflict ? "conflict" : "pending" };
    });
  });
}
export async function reviewCareer(
  id: string,
  approve: boolean,
  userId: number,
) {
  return transaction(async (trx) => {
    await lockRow(trx, "card_catalog", { id: 1 });
    return applyCareerReview(trx, id, approve, userId);
  });
}

export async function approveCareerBatch(ids: string[], userId: number) {
  return transaction(async trx => {
    await lockRow(trx, 'card_catalog', { id: 1 });
    const result = { approved: 0, conflict: 0, skipped: 0 };
    for (const id of new Set(ids)) {
      const { status } = await applyCareerReview(trx, id, true, userId, true);
      if (status === 'approved') result.approved++;
      else if (status === 'conflict') result.conflict++;
      else result.skipped++;
    }
    return result;
  });
}

async function applyCareerReview(trx: Knex.Transaction, id: string, approve: boolean, userId: number, pendingOnly = false) {
  const row = await lockRow(trx, "card_career_reviews", { id });
  if (pendingOnly && row?.status !== 'pending') return { status: 'skipped' };
  if (!row) throw new HttpError(404, "CARD_REVIEW_NOT_FOUND");
  if (!["pending", "conflict"].includes(row.status))
    return { status: row.status };
  if (!approve) {
    await trx("card_career_reviews")
      .where({ id })
      .update({ status: "rejected", handled_by: userId });
    return { status: "rejected" };
  }
  const current = await trx("card_careers")
    .where({ player_id: row.player_id })
    .first();
  const previous: Career | null = current ? JSON.parse(current.payload) : null;
  const fromSnapshot = !String(row.source).startsWith('admin:') || String(row.source).endsWith(':json-import');
  const markConflict = async () => {
    await trx("card_career_reviews")
      .where({ id })
      .update({ status: "conflict" });
    return { status: "conflict" };
  };
  const player = await trx('players').where({ id: row.player_id }).first('team_history');
  const history = normalizeTeamHistory(player.team_history);
  let career: Career;
  let next: string[];
  try {
    career = careerSchema.parse(JSON.parse(row.payload));
    if (Number(current?.revision ?? 0) !== Number(row.expected_revision) ||
      (previous && fromSnapshot && (career.personKey !== previous.personKey || career.observedAt <
        (current.observation ? JSON.parse(current.observation).observedAt : previous.observedAt))) ||
      (previous?.locked && !String(row.source).startsWith("admin:"))) return markConflict();
    if (hasReversedExactDates(career)) throw new HttpError(409, 'CARD_CAREER_DATES');
    next = recordDepartures(history, previous ?? career, career);
  } catch (error) {
    // A legacy proposal may fail today's validation. Classify it before any
    // career/index writes so valid selections in the same batch can proceed.
    if (pendingOnly && (error instanceof z.ZodError || error instanceof SyntaxError ||
      (error instanceof HttpError && ['CARD_CAREER_DATES', 'VALIDATION_FAILED'].includes(error.code)))) return markConflict();
    if (error instanceof z.ZodError || error instanceof SyntaxError) throw new HttpError(400, 'VALIDATION_FAILED');
    throw error;
  }
  await trx("card_careers")
    .insert({
      player_id: row.player_id,
      revision: Number(row.expected_revision) + 1,
      observation: null,
      payload: JSON.stringify(career),
    })
    .onConflict("player_id")
    .merge();
  const indexed = await trx("card_career_tenures").where({ player_id: row.player_id });
  const oldByOrdinal = new Map(indexed.map(t => [Number(t.ordinal), t]));
  for (const ordinal of career.tenures.keys()) {
    const value = tenureProjection(Number(row.player_id), career, ordinal);
    const old = oldByOrdinal.get(ordinal);
    if (!old) await trx("card_career_tenures").insert(value);
    else if (old.payload !== value.payload || old.person_key !== value.person_key)
      await trx("card_career_tenures").where({ player_id: row.player_id, ordinal }).update(value);
  }
  await trx("card_career_tenures").where({ player_id: row.player_id }).where("ordinal", ">=", career.tenures.length).delete();
  if (next.length !== history.length) {
    await trx('players').where({ id: row.player_id }).update({ team_history: JSON.stringify(next) });
    onCommit(trx, invalidatePlayerCache);
  }
  await trx("card_career_reviews")
    .where({ id })
    .update({ status: "approved", handled_by: userId });
  await trx("card_catalog").where({ id: 1 }).increment("revision", 1);
  return { status: "approved" };
}
export async function exportCareers() {
  const rows = await db("players as p")
    .leftJoin("card_careers as c", "c.player_id", "p.id")
    .select("p.id", "p.nickname", "p.is_enabled", "c.revision", "c.payload", "c.observation");
  return rows.map((r) => ({
    playerId: Number(r.id),
    nickname: r.nickname,
    enabled: Boolean(r.is_enabled),
    revision: Number(r.revision ?? 0),
    ...(r.observation ? { career_observed_at: JSON.parse(r.observation).observedAt } : {}),
    career: r.payload ? JSON.parse(r.payload) : null,
  }));
}
