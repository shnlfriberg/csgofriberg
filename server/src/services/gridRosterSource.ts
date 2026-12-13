import { gridBaseRole, gridRoleFacts, playerNationality, type GridRole } from '@friberg/card-link-core';
import type { Knex } from 'knex';
import { z } from 'zod';
import { db } from '../db/knex';
import { HttpError } from '../middleware/common';
import type { Career } from './playerCareers';

export const LOCAL_ID_MIN = 1_000_000_000;

export type GridRosterDifficulty = 'beginner' | 'normal';

export const gridAttributes = z
  .object({
    nickname: z.string().trim().min(1).max(64),
    nationality: z.string().max(100),
    region: z.string().max(80),
    team: z.string().max(150),
    team_history: z.array(z.string().trim().min(1).max(150)).max(500),
    age: z.number().int().min(0).max(120),
    role: z.string().trim().min(1).max(60),
    major_championships: z.number().int().nonnegative(),
    major_appearances: z.number().int().nonnegative(),
    difficulties: z.array(z.enum(['beginner', 'normal'])).max(2),
    is_active: z.boolean(),
    is_enabled: z.boolean(),
  })
  .strict();

export const gridRecord = gridAttributes.extend({
  id: z.number().int().positive().max(2147483647),
  personKey: z.string().min(1).max(250),
  teamEvidence: z.record(z.string(), z.object({ value: z.string(), source: z.url({ protocol: /^https?$/ }).optional() })).optional(),
});

export type GridRecord = z.infer<typeof gridRecord>;

export async function directory(k: Knex, records?: GridRecord[]): Promise<GridRecord[]> {
  if (records) {
    const master = new Set(
      (await k('players').where({ is_enabled: true }).select('id')).map((r) => Number(r.id)),
    );
    return records.map((r) => (r.id < LOCAL_ID_MIN && !master.has(r.id) ? { ...r, is_enabled: false } : r));
  }
  const rows = await k('players as p')
    .leftJoin('card_careers as c', 'c.player_id', 'p.id')
    .orderBy('p.id')
    .select('p.*', 'c.payload');
  const levels = new Map<number, ('beginner' | 'normal')[]>();
  for (const r of await k('player_difficulties')
    .whereIn('difficulty_key', ['beginner', 'normal'])
    .orderBy('difficulty_key'))
    levels.set(r.player_id, [...(levels.get(r.player_id) ?? []), r.difficulty_key]);
  return rows.map((r) => {
    const c: Career | null = r.payload ? JSON.parse(r.payload) : null;
    const teams: NonNullable<GridRecord['teamEvidence']> = Object.create(null);
    for (const t of c?.tenures ?? [])
      if (t.status === 'active' || (t.verified && ['standin', 'loan', 'trial'].includes(t.status)))
        teams[t.teamId] = { value: t.team, source: t.source };
    return {
      id: Number(r.id),
      nickname: r.nickname,
      nationality: r.nationality ?? '',
      region: r.region ?? '',
      team: r.team ?? '',
      team_history: Object.keys(teams),
      teamEvidence: teams,
      age: Number(r.age),
      role: r.role,
      major_championships: Number(r.major_championships),
      major_appearances: Number(r.major_appearances),
      difficulties: levels.get(r.id) ?? [],
      is_active: Boolean(r.is_active),
      is_enabled: Boolean(r.is_enabled),
      personKey: c?.personKey || 'player:' + r.id,
    };
  });
}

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

export async function readGridPlayers(k: Knex, e: Edition, difficulty: GridRosterDifficulty = 'normal') {
  const rows = (await directory(k, e.records)).filter((r) => r.is_enabled && r.difficulties.includes(difficulty));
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
    for (const name of row.team_history) team(name, row.teamEvidence?.[name] ?? { value: name });
    const baseRole = gridBaseRole(row.role);
    if (baseRole) roles.set(baseRole, { value: row.role });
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
