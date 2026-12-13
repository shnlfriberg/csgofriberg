import { randomInt, randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { GRID_ROLES, gridRoleFacts, gridRoleTargets } from '@friberg/shared-core';
import type { Knex } from 'knex';
import { Router } from 'express';
import sharp from 'sharp';
import { z } from 'zod';
import { withShareLock } from '../../../server/src/db/dialect';
import { fingerprint, lockRow, transaction } from '../../../server/src/db/transaction';
import { asyncHandler, HttpError, validateBody } from '../../../server/src/middleware/common';
import { activateEdition, editionSchema, readEdition, type Edition, type Fact } from './catalog';
import { directory, gridAttributes, gridRecord, LOCAL_ID_MIN, type GridRecord } from './directory';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const databaseFile = z
  .object({
    format: z.literal('friberg-grid-database-v1'),
    edition: editionSchema.refine((e) => !!e.records, 'Missing player directory'),
    media: z.record(hash, z.base64().max(2700000)),
  })
  .strict();
type File = z.infer<typeof databaseFile>;
const revision = z.number().int().nonnegative();
const edit = z
  .object({
    revision,
    id: z.number().int().positive().optional(),
    action: z.enum(['save', 'enable', 'disable', 'delete']),
    attributes: gridAttributes.optional(),
    roles: z
      .array(z.string().regex(/^[a-z][a-z0-9-]{0,40}$/))
      .max(50)
      .optional(),
    source: z.url({ protocol: /^https?$/ }).optional(),
    evidence: z.string().trim().min(1).max(500).optional(),
    checked: z.iso.date().optional(),
  })
  .strict();
async function current(
  k: Knex.Transaction,
  expected?: number,
  options: { lock?: 'update' | 'share' | 'none' } = {},
) {
  const lock = options.lock ?? 'update';
  let ptr;
  if (lock === 'update') {
    ptr = await lockRow(k, 'grid_catalog', { id: 1 });
  } else {
    const query = k('grid_catalog').where({ id: 1 });
    if (lock === 'share') withShareLock(k, query);
    ptr = await query.first();
  }
  if (expected !== undefined && ptr.revision !== expected) throw new HttpError(409, 'STALE_ROUND');
  const edition = await readEdition(k, ptr.version);
  edition.records ??= (await directory(k)).map((r) => gridRecord.parse(r));
  return { ptr, edition };
}
async function store(
  k: Knex.Transaction,
  edition: Edition,
  old: { version: string | null; revision: number },
  actor: string,
) {
  const parsed = editionSchema.parse(edition);
  const version = fingerprint(parsed);
  if (version !== old.version) {
    await k('grid_editions')
      .insert({ version, payload: JSON.stringify(parsed), created_at: Date.now(), actor })
      .onConflict('version')
      .ignore();
    await activateEdition(k, version, old.revision + 1, actor);
  }
  return version;
}
function hashes(e: Edition) {
  return [
    ...new Set([
      ...Object.values(e.teamImages ?? {}),
      ...e.players.flatMap((p) => (p.portrait ? [p.portrait] : [])),
    ]),
  ];
}
export async function exportDatabase(k: Knex.Transaction): Promise<File> {
  const { edition } = await current(k, undefined, { lock: 'none' });
  const media: Record<string, string> = {};
  const keys = hashes(edition);
  for (let i = 0; i < keys.length; i += 200) {
    const rows = await k('grid_media')
      .whereIn('hash', keys.slice(i, i + 200))
      .select('hash', 'bytes');
    for (const r of rows) media[r.hash] = Buffer.from(r.bytes).toString('base64');
  }
  if (Object.keys(media).length !== keys.length) throw new HttpError(409, 'GRID_MEDIA_MISSING');
  return { format: 'friberg-grid-database-v1', edition, media };
}
async function checkRecords(k: Knex.Transaction, records: GridRecord[]) {
  const shared = new Map((await directory(k)).map((r) => [r.id, r]));
  const registered = new Map((await k('grid_player_access')).map((r) => [Number(r.id), r.identity]));
  const localIds = new Map([...registered].filter(([id]) => id >= LOCAL_ID_MIN).map(([id, key]) => [key, id]));
  const ids = new Set<number>(),
    localKeys = new Set<string>();
  const norm = (name: string) => name.normalize('NFKC').trim().toLowerCase();
  const names = new Set(
    [...shared.values(), ...records.filter((r) => r.id < LOCAL_ID_MIN)].map((r) => norm(r.nickname)),
  );
  for (const r of records) {
    if (ids.has(r.id)) throw new HttpError(409, 'GRID_CONFLICT');
    ids.add(r.id);
    if (r.id < LOCAL_ID_MIN) {
      const linkedIdentity = registered.get(r.id) ?? shared.get(r.id)?.personKey;
      if (linkedIdentity !== r.personKey) throw new HttpError(409, 'GRID_CONFLICT');
    } else {
      if (
        !r.personKey.startsWith('grid:') || !z.uuid().safeParse(r.personKey.slice(5)).success ||
        localKeys.has(r.personKey) ||
        (localIds.has(r.personKey) && localIds.get(r.personKey) !== r.id) ||
        names.has(norm(r.nickname)) ||
        (registered.has(r.id) && registered.get(r.id) !== r.personKey)
      )
        throw new HttpError(409, 'GRID_CONFLICT');
      names.add(norm(r.nickname));
      localKeys.add(r.personKey);
    }
  }
}
export async function importDatabase(
  k: Knex.Transaction,
  file: File,
  expected: number,
  commit: boolean,
  actor: string,
) {
  const { edition: old, ptr } = await current(k, expected);
  const next = file.edition;
  const records = next.records!;
  await checkRecords(k, records);
  const names = new Map(records.map((r) => [r.id, r.nickname]));
  if (next.players.some((p) => names.get(p.id) !== p.nickname)) throw new HttpError(409, 'GRID_CONFLICT');
  const keys = hashes(next);
  if (keys.length !== Object.keys(file.media).length) throw new HttpError(400, 'GRID_MEDIA_MISSING');
  const known = new Set((await k('grid_media').select('hash')).map((r) => r.hash));
  for (const key of keys) {
    if (!file.media[key]) throw new HttpError(400, 'GRID_MEDIA_MISSING');
    const bytes = Buffer.from(file.media[key], 'base64');
    if (createHash('sha256').update(bytes).digest('hex') !== key)
      throw new HttpError(400, 'GRID_MEDIA_MISSING');
    if (known.has(key)) continue;
    const image = sharp(bytes, { limitInputPixels: 12000000 });
    const meta = await image.metadata().catch(() => { throw new HttpError(400, 'GRID_MEDIA_MISSING'); });
    if (meta.format !== 'webp' || !meta.width || !meta.height || meta.width > 240 || meta.height > 240)
      throw new HttpError(400, 'GRID_MEDIA_MISSING');
    await image.raw().toBuffer().catch(() => { throw new HttpError(400, 'GRID_MEDIA_MISSING'); });
    if (commit) await k('grid_media').insert({ hash: key, bytes }).onConflict('hash').ignore();
  }
  const before = new Map(old.records!.map((r) => [r.id, r]));
  const oldProfiles = new Map(old.players.map((p) => [p.id, p])),
    profiles = new Map(next.players.map((p) => [p.id, p]));
  const added = records.filter((r) => !before.has(r.id)).length;
  const changed = records.filter(
    (r) =>
      before.has(r.id) &&
      (!isDeepStrictEqual(r, before.get(r.id)) ||
        !isDeepStrictEqual(profiles.get(r.id), oldProfiles.get(r.id))),
  ).length;
  const removed = old.records!.filter((r) => !names.has(r.id)).length;
  const aliasesChanged = !isDeepStrictEqual(next.teamAliases, old.teamAliases) ||
    !isDeepStrictEqual(next.roleAliases ?? {}, old.roleAliases ?? {});
  const teamImagesChanged = !isDeepStrictEqual(next.teamImages ?? {}, old.teamImages ?? {});
  const version = commit ? await store(k, next, ptr, actor) : fingerprint(next);
  return { added, changed, removed, aliasesChanged, teamImagesChanged, version,
    revision: ptr.revision + Number(commit && version !== ptr.version) };
}
export async function editPlayer(k: Knex.Transaction, input: z.infer<typeof edit>, actor: string) {
  const { edition, ptr } = await current(k, input.revision);
  const records = edition.records!;
  let record = records.find((r) => r.id === input.id);
  if (input.id && !record) throw new HttpError(404, 'NOT_FOUND');
  const base =
    record && record.id < LOCAL_ID_MIN
      ? await k('players').where({ id: record.id }).first('is_enabled')
      : null;
  if (input.action === 'delete') {
    if (!record || (record.is_enabled && (record.id >= LOCAL_ID_MIN || base?.is_enabled)))
      throw new HttpError(409, 'GRID_CONFLICT');
    edition.records = records.filter((r) => r !== record);
    edition.players = edition.players.filter((p) => p.id !== input.id);
  } else if (input.action === 'save') {
    if (!input.attributes) throw new HttpError(400, 'VALIDATION_FAILED');
    const newTeam = !record || record.team !== input.attributes.team;
    if (!record) {
      let id: number;
      do {
        id = randomInt(LOCAL_ID_MIN, 2147483647);
      } while (records.some((r) => r.id === id) || (await k('grid_player_access').where({ id }).first('id')));
      record = { ...input.attributes, id, personKey: 'grid:' + randomUUID() };
      records.push(record);
    } else Object.assign(record, input.attributes);
    if (
      newTeam &&
      record.is_active &&
      record.role !== 'Coach' &&
      record.team &&
      !record.team_history.includes(record.team)
    )
      record.team_history.push(record.team);
    if (base && !base.is_enabled && record.is_enabled) throw new HttpError(409, 'GRID_CONFLICT');
    const recordId = record.id;
    let profile = edition.players.find((p) => p.id === recordId);
    if (!profile) {
      profile = { id: record.id, nickname: record.nickname, facts: [] };
      edition.players.push(profile);
    }
    profile.nickname = record.nickname;
    const retired = profile.facts.find((f) => f.key === 'retired' && !f.withdrawn);
    if (retired && retired.value !== Number(!record.is_active)) retired.withdrawn = true;
    if (input.roles) {
      // Accept old combined values from existing clients, but only edit the
      // seven supported fields. Never withdraw hidden source records on save.
      const targets = input.roles.map((r) => gridRoleTargets(r, edition.roleAliases));
      if (targets.some((roles) => !roles.length)) throw new HttpError(400, 'VALIDATION_FAILED');
      const desired = new Set(targets.flat());
      const active = gridRoleFacts(profile.facts, edition.roleAliases);
      const present = new Map(
        profile.facts.filter((f) => f.key.startsWith('role:')).map((f) => [f.key.slice(5), f]),
      );
      for (const role of GRID_ROLES) {
        const prev = present.get(role),
          want = desired.has(role);
        if (active.has(role) === want) continue;
        if (!input.source || !input.evidence || !input.checked) throw new HttpError(400, 'VALIDATION_FAILED');
        const entry: Fact = {
          ...prev,
          key: 'role:' + role,
          value: 1,
          source: input.source,
          evidence: input.evidence,
          checked: input.checked,
          manual: true,
          withdrawn: !want,
        };
        if (prev) Object.assign(prev, entry);
        else profile.facts.push(entry);
      }
    }
    await checkRecords(k, records);
  } else {
    if (!record) throw new HttpError(404, 'NOT_FOUND');
    if (input.action === 'enable' && base && !base.is_enabled) throw new HttpError(409, 'GRID_CONFLICT');
    record.is_enabled = input.action === 'enable';
  }
  return { id: record?.id, version: await store(k, edition, ptr, actor) };
}
export const databaseRoutes = Router();
databaseRoutes.get(
  '/export',
  asyncHandler(async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    res.json(await transaction(exportDatabase));
  }),
);
databaseRoutes.post(
  '/import',
  validateBody(z.object({ file: databaseFile, revision, publish: z.boolean() })),
  asyncHandler(async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    res.json(
      await transaction((k) =>
        importDatabase(k, req.body.file, req.body.revision, req.body.publish, 'admin:' + req.user!.id),
      ),
    );
  }),
);
databaseRoutes.post(
  '/player',
  validateBody(edit),
  asyncHandler(async (req, res) => {
    res.json(await transaction((k) => editPlayer(k, req.body, 'admin:' + req.user!.id)));
  }),
);
