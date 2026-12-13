import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { db } from '../../../../server/src/db/knex';
import { ensureSchema } from '../../../../server/src/db/schema';
import { transaction } from '../../../../server/src/db/transaction';
import { editPlayer, exportDatabase, importDatabase, databaseFile } from '../../server/database';
import { activateEdition, buildRoster, readEdition } from '../../server/catalog';
import { buildCatalog, defaults, publish } from '../../../cs-chain/server/catalog';
import { chainPlayerList, createGame, gameState } from '../../../cs-chain/server/games';
const oldUrl = vi.hoisted(() => {
  const url = process.env.DB_URL!;
  if (
    process.env.DB_CLIENT === 'pg' &&
    new URL(url).hostname === '127.0.0.1' &&
    new URL(url).pathname === '/grid_regression_db'
  )
    return url;
  if (!url?.includes('verification') || !url.endsWith('.sqlite3')) throw Error('Isolated database required');
  process.env.DB_URL = url.slice(0, -8) + '.grid-directory.sqlite3';
  return url;
});
describe('independent Grid player database', () => {
  beforeAll(async () => {
    await ensureSchema();
    await ensureSchema();
    for (let i = 0; i < 32; i++) {
      await db('players').insert({
        id: 5000 + i,
        nickname: 'Grid Base ' + i,
        nationality: '丹麦',
        age: 25,
        role: 'Rifler',
        is_enabled: i !== 31,
      });
      await db('player_difficulties').insert({ player_id: 5000 + i, difficulty_key: 'normal' });
    }
  });
  afterAll(async () => {
    await db.destroy();
    process.env.DB_URL = oldUrl;
  });
  it('projects old editions and aliases onto the seven playable roles without rewriting evidence', async () => {
    const file = await transaction(exportDatabase);
    const source = 'https://example.org/news';
    const edition = file.edition;
    edition.roleAliases = { captain: 'In-game leader', reserve: 'Second AWP', invented: 'test-position' };
    const roles = [
      'primary-awper', 'secondary-awper', 'igl-awper', 'anchor', 'assistant-coach', 'invented',
      'captain', 'reserve', 'coach', 'entry', 'support', 'lurker', 'main-awp', 'head-coach',
      'entry-fragger', 'support-player', 'lurk',
    ];
    for (const [i, role] of roles.entries()) {
      const row = edition.records![i];
      row.difficulties = ['beginner', 'normal'];
      if (role === 'assistant-coach') row.role = 'Coach';
      edition.players.push({
        id: row.id, nickname: row.nickname,
        facts: [{ key: 'role:' + role, value: 1, source, evidence: role, checked: '2026-12-11' }],
      });
    }
    edition.players[0].facts.push({ ...edition.players[0].facts[0], key: 'role:awper', evidence: 'direct' });
    edition.players[1].facts.push({ ...edition.players[1].facts[0], key: 'role:coach', withdrawn: true });
    const before = structuredClone(edition);
    for (const difficulty of ['beginner', 'normal'] as const) {
      const { frozen, pool } = await buildRoster(db, edition, difficulty);
      const expected = ['awper', 'coach', 'entry', 'igl', 'lurker', 'rifler', 'support'];
      expect(pool.filter((g) => g.header.kind === 'role').map((g) => g.header.value).sort()).toEqual(expected);
      expect(Object.keys(frozen.groups).filter((k) => k.startsWith('role|')).sort())
        .toEqual(expected.map((r) => 'role|' + r));
      expect(frozen.groups['role|awper'][5000].value).toBe('direct');
      expect(frozen.groups['role|awper'][5001].value).toBe('secondary-awper');
      expect(frozen.groups['role|awper'][5002].value).toBe('igl-awper');
      expect(frozen.groups['role|igl'][5002].value).toBe('igl-awper');
      expect(frozen.groups['role|igl'][5006].value).toBe('captain');
      expect(frozen.groups['role|awper'][5007].value).toBe('reserve');
      expect(frozen.groups['role|coach'][5001]).toBeUndefined();
      expect(frozen.groups['role|coach'][5004]).toBeUndefined();
      expect(frozen.groups['role|support'][5003]).toBeUndefined();
    }
    expect(edition).toEqual(before);
  });

  it('can withdraw a single inherited role without modifying its legacy source', async () => {
    const rollback = new Error('rollback fixture');
    await expect(transaction(async (k) => {
      const file = await exportDatabase(k);
      const { id, personKey, teamEvidence, ...attributes } = file.edition.records![0];
      const old = ['igl-awper', 'anchor'].map((role) => ({
        key: 'role:' + role, value: 1, source: 'https://example.org/old',
        evidence: role, checked: '2026-12-11',
      }));
      file.edition.players.push({ id, nickname: attributes.nickname, facts: structuredClone(old) });
      const ptr = await importDatabase(k, file, 0, true, 'test');
      const saved = await editPlayer(k, {
        id, revision: ptr.revision, action: 'save', attributes, roles: ['igl'],
        source: 'https://example.org/edit', evidence: 'corrected', checked: '2026-12-12',
      }, 'test');
      const edition = await readEdition(k, saved.version);
      expect(edition.players[0].facts.slice(0, 2)).toEqual(old);
      const { frozen } = await buildRoster(k, edition);
      expect(frozen.groups['role|igl'][id].value).toBe('igl-awper');
      expect(frozen.groups['role|awper']?.[id]).toBeUndefined();
      throw rollback;
    })).rejects.toBe(rollback);
  });
  it('creates, edits, disables and deletes independently, and previews, replaces, exports and rolls back complete editions', async () => {
    await transaction(async (k) => {
      const file = await exportDatabase(k);
      expect(await importDatabase(k, databaseFile.parse(JSON.parse(JSON.stringify(file))), 0, false, 'test'))
        .toMatchObject({ added: 0, changed: 0, removed: 0 });
      const attrs = {
        nickname: 'Grid only',
        nationality: '丹麦',
        region: '欧洲',
        team: 'Test',
        team_history: [],
        age: 23,
        role: 'AWPer',
        major_championships: 0,
        major_appearances: 3,
        difficulties: ['normal' as const],
        is_enabled: true,
        is_active: true,
      };
      const created = await editPlayer(
        k,
        {
          revision: 0,
          action: 'save',
          attributes: attrs,
          roles: ['igl-awper'],
          source: 'https://example.org/appointment',
          evidence: 'Both roles on the same team',
          checked: '2026-12-11',
        },
        'test',
      );
      const id = created.id!;
      expect(await k('players').where({ id }).first()).toBeUndefined();
      expect(
        (await buildRoster(k, await readEdition(k, created.version))).frozen.groups['role|igl'][id],
      ).toBeDefined();
      const catalog = await buildCatalog(k, defaults);
      const topic = catalog.topics.find((t) => t.key === 'country:丹麦')!;
      await publish(
        k,
        await buildCatalog(k, {
          ...defaults,
          disabled: catalog.topics.filter((t) => t.key !== topic.key).map((t) => t.key),
        }),
        'test',
        0,
      );
      const owner = { key: 'g:' + randomUUID(), name: 'Guest' };
      const game = await createGame(k, 'solo', [owner], null);
      expect((await chainPlayerList(k, game, owner.key)).players.some((p) => p.id === id)).toBe(true);
      await editPlayer(k, { revision: 1, id, action: 'disable' }, 'test');
      await editPlayer(k, { revision: 2, id, action: 'enable' }, 'test');
      expect(
        (await gameState(k, game, owner.key, { requestId: randomUUID(), turn: 0, playerId: id })).feedback,
      ).toBe('unavailable');
      const full = databaseFile.parse(await exportDatabase(k));
      const row = full.edition.records!.find((p) => p.id === 5000)!;
      row.nickname = 'Grid rename';
      expect((await k('players').where({ id: 5000 }).first()).nickname).toBe('Grid Base 0');
      const bytes = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'red' } })
        .webp()
        .toBuffer();
      const hash = createHash('sha256').update(bytes).digest('hex');
      full.edition.players.push({ id: 5000, nickname: row.nickname, portrait: hash, facts: [] });
      full.media[hash] = bytes.toString('base64');
      await expect(importDatabase(k, { ...full, media: {} }, 3, false, 'test')).rejects.toMatchObject({
        code: 'GRID_MEDIA_MISSING',
      });
      expect(await importDatabase(k, full, 3, false, 'test')).toMatchObject({
        added: 0,
        changed: 1,
        removed: 0,
      });
      expect(await k('grid_media').where({ hash }).first()).toBeUndefined();
      const result = await importDatabase(k, full, 3, true, 'test');
      expect(result.revision).toBe(4);
      expect(await importDatabase(k, full, 4, true, 'test')).toMatchObject({
        added: 0, changed: 0, removed: 0, revision: 4, version: result.version,
      });
      await expect(editPlayer(k, { revision: 3, id, action: 'disable' }, 'test')).rejects.toMatchObject({
        code: 'STALE_ROUND',
      });
      expect(await exportDatabase(k)).toEqual(full);
      await editPlayer(k, { revision: 4, id, action: 'disable' }, 'test');
      await editPlayer(k, { revision: 5, id, action: 'delete' }, 'test');
      const rebound = structuredClone(full);
      const alternateId = id === 2147483647 ? id - 1 : id + 1;
      rebound.edition.records!.find((p) => p.id === id)!.id = alternateId;
      rebound.edition.players.find((p) => p.id === id)!.id = alternateId;
      await expect(importDatabase(k, rebound, 6, false, 'test')).rejects.toMatchObject({ code: 'GRID_CONFLICT' });
      expect((await buildCatalog(k, defaults)).people.some((p) => p.ids.includes(id))).toBe(false);
      await activateEdition(k, result.version, 7, 'test');
      expect((await buildCatalog(k, defaults)).people.some((p) => p.ids.includes(id))).toBe(true);
      expect((await importDatabase(k, file, 7, false, 'test')).removed).toBe(1);
      await k('players').where({ id: 5000 }).update({ is_enabled: false });
      expect((await buildCatalog(k, defaults)).people.some((p) => p.ids.includes(5000))).toBe(false);
      expect((await k('players').where({ id: 5000 }).first()).nickname).toBe('Grid Base 0');
    });
  });
});
