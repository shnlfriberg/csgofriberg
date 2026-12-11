import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { db } from '../../src/db/knex';
import { ensureSchema } from '../../src/db/schema';
import { transaction } from '../../src/card-link/transaction';
import { editPlayer, exportDatabase, importDatabase, databaseFile } from '../../src/grid/database';
import { activateEdition, buildRoster, readEdition } from '../../src/grid/catalog';
import { buildCatalog, defaults, publish } from '../../src/cs-chain/catalog';
import { chainPlayerList, createGame, gameState } from '../../src/cs-chain/games';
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
