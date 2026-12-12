import { GRID_ROLES, gridBaseRole, gridRoleFacts, playerNationality, type GridRole } from '@friberg/card-link-core';
import { z } from 'zod';
import type { Knex } from 'knex';
import { db } from '../db/knex';
import { fingerprint, lockRow, onCommit } from '../card-link/transaction';
import { HttpError } from '../middleware/common';
import { directory, gridRecord, updateAccess } from './directory';
import { invalidateCatalogVersion } from './playerList';
import { generate, headerKey, type Header, type Group, type Person, type Difficulty } from './rules';

const media = z.string().regex(/^[a-f0-9]{64}$/);
const keySchema = z
  .string()
  .max(150)
  .regex(
    /^(maps|rating|cs2Maps|cs2Rating|earnings|retired|prize:\d+|top:20\d\d|role:[a-z][a-z0-9-]{0,40}|team:.+|qual:(?:earnings|maps|ratingLow|ratingHigh|cs2Low|cs2High):\d+(?:\.\d+)?)$/,
  );
const roleObservation = z.object({
  source: z.url({ protocol: /^https?$/ }),
  evidence: z.string().trim().min(1).max(600),
  published: z.iso.date().optional(),
  team: z.string().trim().min(1).max(100).optional(),
  start: z.iso.date().optional(),
  end: z.iso.date().optional(),
}).strict().refine((o) => !o.start || !o.end || o.start <= o.end, 'Invalid role dates');
const fact = z
  .object({
    key: keySchema,
    value: z.number().nonnegative().finite(),
    source: z.url({ protocol: /^https?$/ }),
    checked: z.iso.date(),
    evidence: z.string().trim().min(1).max(500),
    manual: z.boolean().optional(),
    withdrawn: z.boolean().optional(),
    history: z.array(roleObservation).max(200).optional(),
  })
  .strict()
  .refine((f) => !f.history || f.key.startsWith('role:'), 'History requires a role')
  .refine(
    (f) =>
      f.key.startsWith('top:')
        ? Number.isInteger(f.value) && f.value >= 1 && f.value <= 20
        : ['maps', 'cs2Maps'].includes(f.key)
          ? Number.isSafeInteger(f.value)
          : ['rating', 'cs2Rating'].includes(f.key)
            ? f.value <= 5
            : f.key === 'earnings' || f.key.startsWith('prize:')
              ? true
              : [0, 1].includes(f.value),
    'Invalid field value',
  );
const profile = z
  .object({
    id: z.number().int().positive(),
    nickname: z.string().min(1).max(64),
    hltvId: z.number().int().positive().optional(),
    portrait: media.optional(),
    facts: z.array(fact).max(600),
  })
  .strict();
const labels = z.record(z.string().min(1).max(150), z.string().min(1).max(150));
export const editionSchema = z
  .object({
    format: z.literal(1),
    players: z.array(profile).max(10000),
    records: z.array(gridRecord).max(10000).optional(),
    teamAliases: labels,
    roleAliases: labels.optional(),
    teamImages: z.record(z.string().max(150), media).optional(),
  })
  .strict()
  .superRefine((e, ctx) => {
    const ids = new Set<number>(),
      hltv = new Set<number>();
    for (const p of e.players) {
      if (
        ids.has(p.id) ||
        (p.hltvId && hltv.has(p.hltvId)) ||
        new Set(p.facts.map((f) => f.key)).size !== p.facts.length
      )
        ctx.addIssue({ code: 'custom', message: 'Duplicate identity or field: ' + p.id });
      ids.add(p.id);
      if (p.hltvId) hltv.add(p.hltvId);
    }
  });
export type Edition = z.infer<typeof editionSchema>;
export type Fact = z.infer<typeof fact>;
export const emptyEdition = (): Edition => ({ format: 1, players: [], teamAliases: {} });
const EDITION_CACHE_MAX = 4;
const editionCache = new Map<string, Edition>();
const editionActivatedListeners = new Set<() => void>();
export function onEditionActivated(listener: () => void) {
  editionActivatedListeners.add(listener);
  return () => editionActivatedListeners.delete(listener);
}
export async function readEdition(k: Knex, version: string | null): Promise<Edition> {
  if (!version) return emptyEdition();
  if (k === db) {
    const hit = editionCache.get(version);
    if (hit) {
      editionCache.delete(version);
      editionCache.set(version, hit);
      return hit;
    }
  }
  const row = await k('grid_editions').where({ version }).first('payload');
  if (!row) throw new HttpError(404, 'NOT_FOUND');
  const edition = JSON.parse(row.payload) as Edition;
  if (k === db) {
    editionCache.delete(version);
    editionCache.set(version, edition);
    while (editionCache.size > EDITION_CACHE_MAX) editionCache.delete(editionCache.keys().next().value!);
  }
  return edition;
}
export type Reason = {
  value: string | number;
  source?: string;
  evidence?: { source: string; label: string }[];
};
export interface FrozenRoster {
  people: Person[];
  groups: Record<string, Record<string, Reason>>;
}
export async function readGridPlayers(k: Knex, e: Edition, difficulty: Difficulty = 'normal') {
  const rows = (await directory(k,e.records)).filter(r => r.is_enabled && r.difficulties.includes(difficulty));
  const extras = new Map(e.players.map((p) => [p.id, p]));
  return rows.map((row) => {
    const id = Number(row.id);
    const extra = extras.get(id);
    const facts = new Map(extra?.facts.filter((f) => !f.withdrawn).map((f) => [f.key, f]));
    const teams = new Map<string, Reason>();
    const roles = new Map<GridRole, Reason>();
    function team(raw: string, reason: Reason) {
      teams.set(Object.hasOwn(e.teamAliases, raw) ? e.teamAliases[raw] : raw, reason);
    }
    for (const name of row.team_history) team(name, row.teamEvidence?.[name] ?? {value:name});
    const base = gridBaseRole(row.role);
    if (base) roles.set(base, { value: row.role });
    for (const f of facts.values()) {
      if (f.key.startsWith('team:') && f.value)
        team(f.key.slice(5), { value: f.key.slice(5), source: f.source });
    }
    for (const [role, f] of gridRoleFacts(extra?.facts ?? [], e.roleAliases)) {
      const reason: Reason = { value: f.evidence, source: f.source };
      if (f.history?.length)
        reason.evidence = f.history.map((o) => ({
          source: o.source,
          label: [o.team, o.start || o.end ? [o.start, o.end].filter(Boolean).join(' – ') : o.published, o.evidence]
            .filter(Boolean).join(' · '),
        }));
      roles.set(role, reason);
    }
    return {
      id,
      nickname: String(row.nickname),
      portrait: extra?.portrait,
      country: row.nationality ? playerNationality(row.nationality) : '',
      region: String(row.region),
      team: row.team,
      is_active: row.is_active,
      major_championships: Number(row.major_championships),
      major_appearances: Number(row.major_appearances),
      personKey: row.personKey,
      roles,
      teams,
      facts,
    };
  });
}
export async function buildRoster(k: Knex, e: Edition, difficulty: Difficulty = 'normal') {
  const rows = await readGridPlayers(k, e, difficulty);
  const people: Person[] = [],
    groups = new Map<string, Group>(),
    reasons: FrozenRoster['groups'] = Object.create(null);
  const ratingCutoff = new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10);
  const numericCoverage = new Map<string, Set<number>>();
  function covers(field: string, id: number) {
    if (!numericCoverage.has(field)) numericCoverage.set(field, new Set());
    numericCoverage.get(field)!.add(id);
  }
  for (const row of rows) {
    const { id, facts: fs } = row;
    people.push({ id, nickname: row.nickname, ...(row.portrait ? { portrait: row.portrait } : {}) });
    function put(kind: string, value: string, reason: Reason, image?: string) {
      const header: Header = { kind, value, ...(image ? { image } : {}) },
        key = headerKey(header);
      if (!groups.has(key)) {
        groups.set(key, { header, members: new Set() });
        reasons[key] = Object.create(null);
      }
      groups.get(key)!.members.add(id);
      reasons[key][id] = reason;
    }
    for (const [name, reason] of row.teams) put('team', name, reason, e.teamImages?.[name]);
    if (row.country) put('country', row.country, { value: row.country });
    for (const [role, reason] of row.roles) put('role', role, reason);
    if ((fs.get('retired')?.value ?? Number(e.records ? !row.is_active : row.team === '退役')) === 1)
      put('retired', '1', { value: 'retired', source: fs.get('retired')?.source });
    for (const [kind, n, steps] of [
      ['major', row.major_championships, [1, 2, 3]],
      ['appearances', row.major_appearances, [3, 5, 10, 15]],
    ] as const)
      for (const v of steps) if (n >= v) put(kind, String(v), { value: n });
    const payouts = [...fs.values()].filter((f) => f.key.startsWith('prize:'));
    const lowerBound = payouts.reduce((sum, f) => sum + f.value, 0);
    for (const n of [100000, 250000, 500000, 1000000])
      if (lowerBound >= n) {
        covers('qual:earnings:' + n, id);
        put('earnings', String(n), {
          value: '≥ $' + lowerBound.toLocaleString('en-US'),
          evidence: payouts.map((f) => ({ source: f.source, label: f.evidence })),
        });
      }
    for (const f of fs.values()) {
      const reason = { value: f.value, source: f.source };
      if (['maps', 'earnings'].includes(f.key) && f.checked >= ratingCutoff) covers(f.key, id);
      if (f.key.startsWith('qual:') && (!/rating|cs2/.test(f.key) || f.checked >= ratingCutoff))
        covers(f.key, id);
      if (f.key.startsWith('top:'))
        for (const rank of [1, 5, 10, 20])
          if (f.value <= rank)
            put('top', String(rank), { value: f.key.slice(4) + ' #' + f.value, source: f.source });
      if (f.key === 'earnings' || f.key === 'maps') {
        for (const n of f.key === 'maps' ? [500, 1000, 1500, 2000] : [100000, 250000, 500000, 1000000])
          if (f.value >= n) {
            covers('qual:' + f.key + ':' + n, id);
            put(f.key, String(n), {
              value: f.checked < ratingCutoff ? '≥ ' + f.value + ' (' + f.checked + ')' : f.value,
              source: f.source,
            });
          }
      }
      if (f.key === 'rating' || f.key === 'cs2Rating') {
        const count = fs.get(f.key === 'rating' ? 'maps' : 'cs2Maps');
        if (!count || count.checked !== f.checked || f.checked < ratingCutoff) continue;
        const prefix = f.key === 'rating' ? 'rating' : 'cs2';
        covers(prefix + 'Low', id);
        covers(prefix + 'High', id);
        if (count.value < 100) continue;
        for (const n of [0.9, 0.95, 1]) if (f.value < n) put(prefix + 'Low', n.toFixed(2), reason);
        for (const n of [1.1, 1.15, 1.2]) if (f.value >= n) put(prefix + 'High', n.toFixed(2), reason);
      }
      if (f.key.startsWith('qual:') && f.value && (!/rating|cs2/.test(f.key) || f.checked >= ratingCutoff)) {
        const [, kind, v] = f.key.split(':');
        put(kind, v, { value: f.evidence, source: f.source });
      }
    }
  }
  // Incomplete numeric tables remain available for review. Missing data cannot eliminate a valid answer.
  const metrics = new Set(['maps', 'earnings', 'ratingLow', 'ratingHigh', 'cs2Low', 'cs2High']);
  const pool = [...groups.values()].filter((g) => {
    if (g.members.size < 2 || g.members.size === people.length) return false;
    if (!metrics.has(g.header.kind)) return true;
    const covered = new Set([
      ...(numericCoverage.get(g.header.kind) ?? []),
      ...(numericCoverage.get('qual:' + g.header.kind + ':' + g.header.value) ?? []),
    ]);
    if (covered.size < people.length) g.known = covered;
    return covered.size >= 2;
  });
  return { frozen: { people, groups: reasons }, pool };
}

export async function prepare(
  k: Knex,
  patch: Edition,
  manual: boolean,
  previous: string | null,
  difficulty: Difficulty = 'normal',
) {
  const old = await readEdition(k, previous);
  if (patch.records && fingerprint(patch.records) !== fingerprint(old.records ?? []))
    throw new HttpError(400,'VALIDATION_FAILED');
  const rows = new Map(old.players.map((p) => [p.id, structuredClone(p)]));
  const roster = await directory(k,old.records);
  const names = new Map(roster.map((p) => [Number(p.id), p.nickname]));
  const changes: Array<{ id: number; key: string; from: unknown; to: unknown }> = [];
  const conflicts: Array<{ id: number; key: string; reason: string }> = [];
  for (const p of patch.players) {
    if (names.get(p.id) !== p.nickname) {
      conflicts.push({ id: p.id, key: 'nickname', reason: 'identity' });
      continue;
    }
    const prior = rows.get(p.id);
    if (prior?.hltvId && p.hltvId && prior.hltvId !== p.hltvId) {
      conflicts.push({ id: p.id, key: 'hltvId', reason: 'identity' });
      continue;
    }
    const fields = new Map(prior?.facts.map((f) => [f.key, f]));
    for (const f of p.facts) {
      if (manual && f.key.startsWith('role:') && !GRID_ROLES.some((role) => f.key === 'role:' + role))
        throw new HttpError(400, 'VALIDATION_FAILED');
      const before = fields.get(f.key);
      if (!manual && before && (before.manual || before.checked > f.checked)) {
        if (before.value !== f.value)
          conflicts.push({ id: p.id, key: f.key, reason: before.manual ? 'manual' : 'older' });
        continue;
      }
      const { manual: locked, withdrawn, ...record } = f;
      const next = {
        ...record,
        ...(before?.history && !record.history ? { history: before.history } : {}),
        ...(manual ? { manual: true, ...(withdrawn ? { withdrawn: true } : {}) } : {}),
      };
      if (JSON.stringify(before) !== JSON.stringify(next))
        changes.push({ id: p.id, key: f.key, from: before?.value ?? null, to: f.value });
      fields.set(f.key, next);
    }
    for (const key of ['hltvId', 'portrait'] as const)
      if (p[key] !== undefined && prior?.[key] !== p[key])
        changes.push({ id: p.id, key, from: prior?.[key] ?? null, to: p[key] });
    rows.set(p.id, {
      ...prior,
      ...p,
      facts: [...fields.values()].sort((a, b) => a.key.localeCompare(b.key)),
    });
  }
  const edition = editionSchema.parse({
    format: 1,
    ...(old.records ? {records:old.records} : {}),
    players: [...rows.values()].sort((a, b) => a.id - b.id),
    teamAliases: { ...old.teamAliases, ...patch.teamAliases },
    roleAliases: { ...old.roleAliases, ...patch.roleAliases },
    teamImages: { ...old.teamImages, ...patch.teamImages },
  });
  for (const kind of ['teamAliases', 'roleAliases', 'teamImages'] as const) {
    for (const [key, value] of Object.entries(patch[kind] ?? {}))
      if (old[kind]?.[key] !== value)
        changes.push({ id: 0, key: kind + ':' + key, from: old[kind]?.[key] ?? null, to: value });
  }
  const images = [
    ...new Set([
      ...Object.values(edition.teamImages ?? {}),
      ...edition.players.flatMap((p) => (p.portrait ? [p.portrait] : [])),
    ]),
  ];
  for (let i = 0; i < images.length; i += 200)
    if (
      (
        await k('grid_media')
          .whereIn('hash', images.slice(i, i + 200))
          .select('hash')
      ).length !== images.slice(i, i + 200).length
    )
      throw new HttpError(400, 'GRID_MEDIA_MISSING');
  const version = fingerprint(edition);
  const { pool, frozen } = await buildRoster(k, edition, difficulty);
  const sample = generate(pool, version);
  return {
    edition,
    version,
    changes,
    conflicts,
    sample,
    eligible: frozen.people.length,
    headers: pool.length,
  };
}
export async function activateEdition(k: Knex.Transaction, version: string, revision: number, actor: string) {
  const edition = await readEdition(k,version);
  const hasAccess = await k('grid_player_access').first('id');
  if (edition.records && !hasAccess) {
    // Old rounds can reference a linked player omitted by the very first full replacement.
    await updateAccess(k, await directory(k));
  }
  if (edition.records || hasAccess)
    await updateAccess(k, edition.records ?? await directory(k));
  await k('grid_catalog').where({ id: 1 }).update({ version, revision });
  await k('grid_catalog_history').insert({ version, revision, actor, created_at: Date.now() });
  invalidateCatalogVersion();
  onCommit(k, () => {
    for (const listener of editionActivatedListeners) listener();
  });
}
export async function change(
  k: Knex.Transaction,
  patch: Edition,
  revision: number,
  manual: boolean,
  publish: boolean,
  actor: string,
  difficulty: Difficulty = 'normal',
) {
  const ptr = await lockRow(k, 'grid_catalog', { id: 1 });
  if (ptr.revision !== revision) throw new HttpError(409, 'STALE_ROUND');
  const { edition, ...result } = await prepare(k, patch, manual, ptr.version, difficulty);
  if (publish && result.conflicts.length) throw new HttpError(409, 'GRID_CONFLICT');
  if (publish && result.version !== ptr.version) {
    await k('grid_editions')
      .insert({ version: result.version, payload: JSON.stringify(edition), actor, created_at: Date.now() })
      .onConflict('version')
      .ignore();
    await activateEdition(k, result.version, revision + 1, actor);
  }
  return result;
}
