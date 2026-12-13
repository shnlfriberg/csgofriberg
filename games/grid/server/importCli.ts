import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { db } from '../../../server/src/db/knex';
import { change, buildRoster, editionSchema } from './catalog';
import { cluesCanCross, generate, signature, headerKey } from './rules';
import { ensureGridSchema } from './schema';

async function run() {
  const [command, input, mediaDir] = process.argv.slice(2);
  if (!['preview', 'publish', 'verify'].includes(command) || !input)
    throw Error('Usage: grid/importCli preview|publish|verify edition.json [media-directory]');
  const edition = editionSchema.parse(JSON.parse(await readFile(input, 'utf8')));
  if (command === 'verify') {
    const reports = [];
    for (const difficulty of ['beginner', 'normal'] as const) {
      const { pool, frozen } = await buildRoster(db, edition, difficulty),
        seen = new Set<string>(),
        kinds: Record<string, number> = {},
        recent: string[] = [];
      for (let i = 0; i < 1000; i++) {
        const puzzle = generate(pool, null, recent);
        for (let cell = 0; cell < 9; cell++) {
          const column = puzzle.headers[cell % 3], row = puzzle.headers[3 + Math.floor(cell / 3)];
          if (!cluesCanCross(column, row))
            throw Error('Conflicting grid clues: ' + headerKey(column) + ' × ' + headerKey(row));
          const a = frozen.groups[headerKey(puzzle.headers[cell % 3])],
            b = frozen.groups[headerKey(puzzle.headers[3 + Math.floor(cell / 3)])];
          const expected = Object.keys(a)
            .map(Number)
            .filter((id) => Object.hasOwn(b, id));
          const answers = puzzle.answers[cell];
          if (!answers.length || expected.length !== answers.length || answers.some((id) => !a[id] || !b[id]))
            throw Error('Incorrect intersection');
          if (answers.length >= Math.min(Object.keys(a).length, Object.keys(b).length))
            throw Error('One clue contains all answers to the other clue');
        }
        for (const h of puzzle.headers) kinds[h.kind] = (kinds[h.kind] ?? 0) + 1;
        const sig = signature(puzzle.headers);
        seen.add(sig);
        recent.unshift(sig);
        recent.splice(6);
      }
      reports.push({
        difficulty,
        boards: 1000,
        verifiedCells: 9000,
        unique: seen.size,
        eligible: frozen.people.length,
        headers: pool.length,
        kinds,
      });
    }
    console.log(JSON.stringify(reports));
    return;
  }
  if (command === 'publish') await ensureGridSchema(db);
  const images = [
    ...new Set([
      ...Object.values(edition.teamImages ?? {}),
      ...edition.players.flatMap((p) => (p.portrait ? [p.portrait] : [])),
    ]),
  ];
  const imported = new Map<string, Buffer>();
  for (const hash of images) {
    if (await db('grid_media').where({ hash }).first('hash')) continue;
    const bytes = await readFile(
      path.join(mediaDir ?? path.join(path.dirname(input), 'media'), hash + '.webp'),
    );
    const meta = await sharp(bytes, { limitInputPixels: 12000000 }).metadata();
    if (
      createHash('sha256').update(bytes).digest('hex') !== hash ||
      meta.format !== 'webp' ||
      !meta.width ||
      meta.width > 240 ||
      !meta.height ||
      meta.height > 240
    )
      throw Error('Invalid media: ' + hash);
    imported.set(hash, bytes);
  }
  const trx = await db.transaction();
  try {
    for (const [hash, bytes] of imported)
      await trx('grid_media').insert({ hash, bytes }).onConflict('hash').ignore();
    const ptr = await trx('grid_catalog').where({ id: 1 }).first();
    const result = await change(trx, edition, ptr.revision, false, command === 'publish', 'local-import');
    if (result.conflicts.length) throw Error('Review conflicts: ' + JSON.stringify(result.conflicts));
    if (command === 'publish') await trx.commit();
    else await trx.rollback();
    console.log(
      JSON.stringify({
        command,
        version: result.version,
        changed: result.changes.length,
        eligible: result.eligible,
        headers: result.headers,
        media: images.length,
      }),
    );
  } catch (error) {
    if (!trx.isCompleted()) await trx.rollback();
    throw error;
  }
}
void run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.destroy());
