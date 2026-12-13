import { randomUUID } from 'crypto';
import type { Knex } from 'knex';
import { z } from 'zod';
import { db } from '../db/knex';
import { fingerprint, lockRow, transaction } from '../db/transaction';
import { HttpError } from '../middleware/common';
import { shanghaiDay } from './shanghaiDay';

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
  .refine((v) => ['http:', 'https:'].includes(new URL(v).protocol));

export const sourceTenureSchema = z
  .object({
    teamId: z.string().min(1).max(180),
    team: z.string().min(1).max(120),
    game: z.enum(['csgo', 'cs2']),
    start: date.nullable(),
    end: date.nullable(),
    precision: z.enum(['day', 'month', 'year', 'unknown']),
    status: z.enum([
      'active',
      'loan',
      'inactive',
      'staff',
      'trial',
      'standin',
      'unknown',
    ]),
    rawDates: z.string().max(300),
    source: sourceUrl,
    verified: z.boolean().default(false),
  })
  .strict();

export const tenureSchema = sourceTenureSchema.extend({
  sourceSnapshot: sourceTenureSchema.optional(),
  manual: z.object({
    fields: z.array(z.enum(['teamId', 'team', 'game', 'start', 'end', 'precision', 'status', 'rawDates', 'source', 'verified'])).min(1).max(10),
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

export const hasReversedExactDates = (career: Career) => career.tenures.some((t) =>
  t.status !== 'staff' && t.precision === 'day' && t.start !== null && t.end !== null && t.start > t.end);

export const careerSubmissionSchema = z
  .object({
    playerId: z.number().int().positive(),
    expectedRevision: z.number().int().nonnegative(),
    observationOnly: z.literal(true).optional(),
    career: careerSchema,
  })
  .strict();

type Tenure = Career['tenures'][number];
const careerFields = ['teamId', 'team', 'game', 'start', 'end', 'precision', 'status', 'rawDates', 'source', 'verified'] as const;
type CareerField = typeof careerFields[number];
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export const sourceData = (t: Tenure) =>
  Object.fromEntries(careerFields.map((k) => [k, t[k]])) as Omit<Tenure, 'manual' | 'sourceSnapshot'>;

const base = (t: Tenure) => t.sourceSnapshot ?? sourceData(t);

// Never match by ordinal: a source can insert an older team anywhere in its list.
function matchTenure(t: Tenure, previous: Tenure[], used: Set<number>): number {
  const available = previous.map((p, i) => ({ p, i })).filter(({ p, i }) =>
    !used.has(i) && (base(p).status === t.status || (p.status !== 'staff' && t.status !== 'staff')));
  const exact = available.filter(({ p }) => equal(base(p), sourceData(t)) || equal(sourceData(p), sourceData(t)));
  if (exact.length === 1) return exact[0].i;
  if (exact.length > 1 && exact.every(({ p }) => !p.manual && equal(sourceData(p), sourceData(exact[0].p)))) return exact[0].i;
  const group = available.filter(({ p }) => {
    const b = base(p);
    return b.teamId === t.teamId && b.game === t.game && b.status === t.status;
  });
  const anchored = group.filter(({ p }) => {
    const b = base(p);
    return (b.start && b.start === t.start) || (b.end && b.end === t.end) || b.rawDates === t.rawDates;
  });
  if (anchored.length === 1) return anchored[0].i;
  return group.length === 1 ? group[0].i : -1;
}

export function sameCareerData(a: Career, b: Career): boolean {
  // Page revision/observation-only changes are not a new career. Open-ended
  // tenures still update because their actual calculation endpoint changes.
  return equal(
    [a.personKey, a.page, a.aliases, a.locked, a.tenures, a.syncWarnings ?? []],
    [b.personKey, b.page, b.aliases, b.locked, b.tenures, b.syncWarnings ?? []],
  );
}

// Warnings explain a proposal. A cleared warning on an approved snapshot,
// without a change to the player or a new conflict, needs no separate review.
export function requiresCareerReview(previous: Career | null, merged: ReturnType<typeof mergeCareer>) {
  if (merged.conflict) return true;
  if (!previous) return merged.career.tenures.length > 0;
  return !sameCareerData({ ...previous, syncWarnings: merged.career.syncWarnings }, merged.career);
}

// The source can identify a formerly unknown job at the exact same dates.
// Keep the approved rows if the count is conserved and the only transition
// in that group is unknown -> staff (e.g. concurrent coach and streamer).
function confirmedNonplaying(previous: Tenure[], incoming: Tenure[]) {
  const key = (t: Tenure) => JSON.stringify([t.teamId, t.game, t.source, t.start, t.rawDates]);
  const groups = new Map<string, number[]>();
  previous.forEach((t, i) => {
    const id = key(t);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(i);
  });
  const retained = new Set<number>();
  for (const [id, indices] of groups) {
    const unknowns = indices.filter((i) => previous[i].status === 'unknown');
    if (!unknowns.length || indices.some((i) => !['unknown', 'staff'].includes(previous[i].status))) continue;
    const first = previous[unknowns[0]];
    if (!first.rawDates || !(first.start || first.end) || unknowns.some((i) =>
      previous[i].manual || previous[i].sourceSnapshot || !equal(sourceData(previous[i]), sourceData(first)))) continue;
    const fresh = incoming.filter((t) => key(t) === id);
    if (fresh.length !== indices.length || fresh.some((t) => !['staff', 'unknown'].includes(t.status))) continue;
    const count = unknowns.length - fresh.filter((t) => t.status === 'unknown').length;
    for (const i of unknowns.slice(0, Math.max(0, count))) retained.add(i);
  }
  return retained;
}

export function mergeCareer(previous: Career | null, incoming: Career, admin: boolean): { career: Career; conflict: boolean } {
  if (!previous) {
    return {
      career: {
        ...incoming,
        tenures: incoming.tenures.filter((t) => t.status !== 'staff').map((t) => (admin ? t : sourceData(t))),
        ...(admin ? {} : { locked: false, syncWarnings: [] }),
      },
      conflict: false,
    };
  }
  if (!admin && previous.personKey !== incoming.personKey) {
    return { career: { ...previous, syncWarnings: ['人物来源身份不同，禁止自动合并。'] }, conflict: true };
  }
  // Reserve unambiguous source anchors before matching gaps. A newly inserted
  // spell must not consume a later re-entry with the same club. An upstream
  // role correction (e.g. active -> loan) can still describe the same spell.
  const anchors = new Map<Tenure, number>();
  const retained = confirmedNonplaying(previous.tenures, incoming.tenures);
  const used = new Set(retained);
  const anchor = (a: Tenure, b: Tenure) => a.teamId === b.teamId &&
    ((a.start !== null && a.start === b.start && (a.game === b.game ||
      (a.rawDates.trim().startsWith(a.start) && b.rawDates.trim().startsWith(a.start)))) ||
      (a.rawDates === b.rawDates && !!a.rawDates && (!!a.start || !!a.end)));
  const incomingBase = (t: Tenure) => (admin && t.sourceSnapshot ? t.sourceSnapshot : t);
  // A player may coach the same team concurrently. Match within the source
  // role first, then reserve unique cross-role corrections on remaining spells.
  for (const sameRole of [true, false]) {
    const matches = (p: Tenure, t: Tenure) => (!sameRole || base(p).status === incomingBase(t).status) && anchor(base(p), incomingBase(t));
    for (const t of incoming.tenures) {
      if (anchors.has(t)) continue;
      const candidates = previous.tenures.map((p, i) => (!used.has(i) && matches(p, t) ? i : -1)).filter((i) => i >= 0);
      if (candidates.length !== 1) continue;
      const i = candidates[0];
      if (incoming.tenures.filter((other) => !anchors.has(other) && matches(previous.tenures[i], other)).length !== 1) continue;
      anchors.set(t, i);
      used.add(i);
    }
  }
  const warnings: string[] = [];
  const tenures: Tenure[] = [];
  const positions = new Map<Tenure, number>();
  for (const fresh of incoming.tenures) {
    const index = anchors.get(fresh) ?? matchTenure(incomingBase(fresh), previous.tenures, used);
    if (index < 0) {
      if (fresh.status === 'staff') continue;
      const ambiguous = !admin && previous.tenures.some((p, i) => !used.has(i) && p.status !== 'staff' && base(p).teamId === fresh.teamId && base(p).game === fresh.game);
      if (ambiguous) { warnings.push(`${fresh.team}：多次入队或身份变化无法唯一匹配，保留旧记录，需人工核对。`); continue; }
      tenures.push(admin ? { ...fresh, manual: fresh.manual ?? { fields: [...careerFields], source: fresh.source, checkedAt: incoming.observedAt, note: '管理员新增任期；采集不会覆盖这些字段。' } } : sourceData(fresh));
      continue;
    }
    used.add(index);
    const old = previous.tenures[index], original = base(old);
    if (fresh.status === 'staff' && old.status === 'staff') {
      retained.add(index);
      continue;
    }
    if (admin) {
      const changed = careerFields.filter((k) => !equal(old[k], fresh[k]));
      if (!changed.length) { tenures.push({ ...old, ...fresh }); continue; }
      const protectedFields = [...new Set([...(old.manual?.fields ?? []), ...(fresh.manual?.fields ?? []), ...changed])];
      tenures.push({
        ...fresh,
        sourceSnapshot: original,
        manual: {
          fields: protectedFields,
          source: fresh.manual?.source ?? fresh.source,
          checkedAt: fresh.manual?.checkedAt ?? incoming.observedAt,
          note: fresh.manual?.note ?? old.manual?.note ?? '管理员修订；后续采集保留这些字段。',
        },
      });
    } else {
      const merged = { ...old };
      for (const key of careerFields) {
        const protectedField = old.manual?.fields.includes(key);
        if (protectedField) {
          if (!equal(fresh[key], original[key]) && !equal(fresh[key], old[key]))
            warnings.push(`${old.team} · ${key}：新来源与人工修订不同，已保留人工值。`);
        } else if (!equal(fresh[key], original[key])) {
          // Assignment through the common keyed record preserves schema types.
          (merged as unknown as Record<CareerField, unknown>)[key] = fresh[key];
        }
      }
      // Retain the source baseline only for manual overlays; ordinary unchanged
      // rows stay byte-for-byte stable and do not create noisy review revisions.
      if (old.manual) merged.sourceSnapshot = sourceData(fresh);
      tenures.push(merged);
    }
    positions.set(tenures[tenures.length - 1], index);
  }
  previous.tenures.forEach((old, i) => {
    if (retained.has(i) || (!used.has(i) && old.status === 'staff')) {
      tenures.splice(i, 0, old);
      positions.set(old, i);
    } else if (!admin && !used.has(i)) {
      tenures.push(old);
      positions.set(old, i);
      warnings.push(`${old.team}：新来源未匹配到原任期，保留原记录，需人工核对。`);
    }
  });
  // Preserve original order for existing entries so upstream reordering does
  // not invalidate manual row references; genuinely new entries are appended.
  if (!admin) tenures.sort((a, b) => (positions.get(a) ?? previous.tenures.length) - (positions.get(b) ?? previous.tenures.length));
  const career = {
    ...incoming,
    tenures,
    locked: admin ? incoming.locked : previous.locked,
    aliases: admin ? incoming.aliases : [...new Set([...previous.aliases, ...incoming.aliases])],
    syncWarnings: admin ? incoming.syncWarnings : [...new Set(warnings)],
  };
  return { career, conflict: warnings.length > 0 };
}

interface Observation {
  observedAt: string;
  sourceRevision: string;
  ordinals: number[];
}

function nextDay(day: string) {
  return new Date(Date.parse(day + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
}

// Observations extend only the parser's open boundary. A corrected start, role,
// team, manual end, or missing spell cannot be inferred from a successful fetch.
export function observedSpells(old: Career, fresh: Career): Observation | null {
  if (old.locked || old.personKey !== fresh.personKey || old.page !== fresh.page ||
      fresh.aliases.some((name) => !old.aliases.includes(name)) ||
      fresh.observedAt < old.observedAt || fresh.observedAt > shanghaiDay()) return null;
  const end = nextDay(fresh.observedAt);
  const merged = mergeCareer(old, fresh, false);
  if (merged.conflict || merged.career.tenures.length !== old.tenures.length) return null;
  for (const [i, t] of merged.career.tenures.entries()) {
    const previous = old.tenures[i];
    if (JSON.stringify(sourceData(previous)) === JSON.stringify(sourceData(t))) continue;
    if (t.end !== end || !previous.end || previous.end > end || !/\bpresent\b/i.test(t.rawDates) ||
        JSON.stringify(sourceData(previous)) !== JSON.stringify({ ...sourceData(t), end: previous.end })) return null;
  }
  const key = (t: Career['tenures'][number]) => JSON.stringify({ ...sourceData(t), end: null });
  const incoming = new Map<string, number>();
  for (const t of fresh.tenures) {
    if (t.end === end && /\bpresent\b/i.test(t.rawDates)) incoming.set(key(t), (incoming.get(key(t)) ?? 0) + 1);
  }
  const ordinals: number[] = [];
  for (const [i, t] of old.tenures.entries()) {
    if (t.status === 'staff' || t.status === 'unknown' || t.manual?.fields.includes('end') ||
        !t.end || t.end >= end || !/\bpresent\b/i.test(t.rawDates)) continue;
    const baseline = t.sourceSnapshot ?? t;
    if (baseline.end !== nextDay(old.observedAt)) continue;
    const id = key(baseline);
    if (incoming.get(id) !== 1) continue;
    if (old.tenures.some((other, j) => j !== i && key(other.sourceSnapshot ?? other) === id)) continue;
    ordinals.push(i);
  }
  return ordinals.length ? { observedAt: fresh.observedAt, sourceRevision: fresh.sourceRevision, ordinals } : null;
}

export function withObservation(career: Career, observation?: string | null): Career {
  if (!observation) return career;
  const proof: Observation = JSON.parse(observation);
  const ordinals = new Set(proof.ordinals);
  const end = nextDay(proof.observedAt);
  return { ...career, tenures: career.tenures.map((t, i) => (ordinals.has(i) ? { ...t, end } : t)) };
}

export async function careerReceipt<T>(
  trx: Knex.Transaction,
  scope: string,
  id: string,
  input: unknown,
  work: () => Promise<T>,
): Promise<T> {
  if (!/^[\w-]{8,64}$/.test(id)) throw new HttpError(400, 'VALIDATION_FAILED');
  const hash = fingerprint(input),
    old = await trx('card_requests').where({ scope, request_id: id }).first();
  if (old) {
    if (old.fingerprint !== hash)
      throw new HttpError(409, 'CARD_REQUEST_CONFLICT');
    return JSON.parse(old.response);
  }
  const result = await work();
  await trx('card_requests').insert({
    scope,
    request_id: id,
    fingerprint: hash,
    response: JSON.stringify(result),
    created_at: Date.now(),
  });
  return result;
}

export async function submitCareer(
  input: z.infer<typeof careerSubmissionSchema>,
  source: string,
  requestId: string,
) {
  return transaction(async (trx) => {
    await lockRow(trx, 'card_catalog', { id: 1 });
    return careerReceipt(trx, `career:${source}`, requestId, input, async () => {
      // Reject before the review fallback. A clock error is not evidence of a transfer.
      if (input.career.observedAt > shanghaiDay())
        throw new HttpError(422, 'CAREER_FUTURE_OBSERVATION');
      if (!(await trx('players').where({ id: input.playerId }).first()))
        throw new HttpError(404, 'PLAYER_NOT_FOUND');
      const current = await trx('card_careers')
        .where({ player_id: input.playerId })
        .first();
      const previous: Career | null = current ? careerSchema.parse(JSON.parse(current.payload)) : null;
      const lastSeen = current?.observation ? JSON.parse(current.observation).observedAt : previous?.observedAt;
      if (input.observationOnly) {
        if (!previous || Number(current.revision) !== input.expectedRevision)
          throw new HttpError(409, 'CARD_VERSION_CONFLICT');
        const proof = observedSpells(previous, careerSchema.parse(input.career));
        if (proof && proof.observedAt > lastSeen) {
          await trx('card_careers').where({ player_id: input.playerId }).update({ observation: JSON.stringify(proof) });
          await trx('card_catalog').where({ id: 1 }).increment('revision', 1);
          return { id: '', status: 'observed' };
        }
        if (proof) return { id: '', status: 'unchanged' };
        // A source change, protected end or newly locked career uses the ordinary review path.
      }
      const admin = source.startsWith('admin:');
      const merged = mergeCareer(previous, careerSchema.parse(input.career), admin);
      const id = randomUUID(),
        conflict =
          Number(current?.revision ?? 0) !== input.expectedRevision ||
          (!admin && previous && input.career.observedAt < lastSeen) ||
          (previous?.locked && !admin) || merged.conflict || hasReversedExactDates(merged.career);
      const staffRows = (c: Career | null) => c?.tenures.filter((t) => t.status === 'staff') ?? [];
      const staffChanged = JSON.stringify(staffRows(previous)) !== JSON.stringify(staffRows(input.career));
      if (!requiresCareerReview(previous, merged) && (!conflict || (staffChanged && !hasReversedExactDates(merged.career))))
        return { id: '', status: 'unchanged' };
      await trx('card_career_reviews').insert({
        id,
        player_id: input.playerId,
        expected_revision: input.expectedRevision,
        payload: JSON.stringify(merged.career),
        status: conflict ? 'conflict' : 'pending',
        source,
        created_at: Date.now(),
      });
      return { id, status: conflict ? 'conflict' : 'pending' };
    });
  });
}

export interface CareerImport {
  career?: Career | null;
  career_revision?: number;
  _scraped_career?: Career;
  _crawl_status?: string;
}

export async function queueImportedCareer(
  trx: Knex.Transaction,
  id: number,
  input: CareerImport,
  stored: { revision: number; career: Career } | undefined,
  userId: number,
) {
  const observation = input._scraped_career;
  const incoming = observation ?? input.career;
  const previous = stored?.career ?? null;
  if ((input._crawl_status && input._crawl_status !== 'success') || !incoming ||
      (observation && !observation.tenures.length) || (previous && sameCareerData(previous, incoming))) return 'unchanged';
  const merged = mergeCareer(previous, incoming, !observation);
  if (!requiresCareerReview(previous, merged)) return 'unchanged';
  const expected = stored ? (input.career_revision ?? stored.revision) : 0;
  const source = observation ? 'scraper:json-import' : `admin:${userId}:json-import`;
  const stale = previous && (incoming.personKey !== previous.personKey || incoming.observedAt < previous.observedAt);
  const status = expected !== (stored?.revision ?? 0) || merged.conflict || stale || hasReversedExactDates(merged.career) ||
    (previous?.locked && observation) ? 'conflict' : 'pending';
  const payload = JSON.stringify(merged.career);
  const values = { player_id: id, expected_revision: expected, source, status, payload };
  if (await trx('card_career_reviews').where(values).first('id')) return 'alreadyQueued';
  await trx('card_career_reviews').insert({ ...values, id: randomUUID(), created_at: Date.now() });
  return status;
}

export async function exportCareers() {
  const rows = await db('players as p')
    .leftJoin('card_careers as c', 'c.player_id', 'p.id')
    .select('p.id', 'p.nickname', 'p.is_enabled', 'c.revision', 'c.payload', 'c.observation');
  return rows.map((r) => ({
    playerId: Number(r.id),
    nickname: r.nickname,
    enabled: Boolean(r.is_enabled),
    revision: Number(r.revision ?? 0),
    ...(r.observation ? { career_observed_at: JSON.parse(r.observation).observedAt } : {}),
    career: r.payload ? JSON.parse(r.payload) : null,
  }));
}
