import type { Knex } from 'knex';
import { SINGLE_GAME_TTL_SECONDS } from '../../../server/src/services/singleGameStore';

export const GRID_COLUMNS = {
  grid_player_access: ['id','identity','enabled','generation'],
  grid_editions: ['version', 'payload', 'actor', 'created_at'],
  grid_catalog_history: ['revision', 'version', 'actor', 'created_at'],
  grid_catalog: ['id', 'version', 'revision'],
  grid_rosters: ['hash', 'payload'],
  grid_puzzles: ['id', 'day', 'difficulty', 'roster', 'payload'],
  grid_games: [
    'id',
    'owner',
    'slot',
    'difficulty',
    'mode',
    'day',
    'puzzle',
    'moves',
    'score',
    'finished',
    'version',
    'created_at',
    'expires_at',
    'left_at',
    'replacement_id',
  ],
  grid_media: ['hash', 'bytes'],
};
export async function ensureGridSchema(k: Knex) {
  const create = async (name: string, columns: (t: Knex.CreateTableBuilder) => void) => {
    if (!(await k.schema.hasTable(name))) await k.schema.createTable(name, columns);
  };
  await create('grid_editions', (t) => {
    t.string('version', 64).primary();
    t.text('payload').notNullable();
    t.string('actor').notNullable();
    t.bigInteger('created_at').notNullable();
  });
  await create('grid_player_access', (t) => {
    t.integer('id').primary();
    t.string('identity',250).notNullable();
    t.boolean('enabled').notNullable();
    t.integer('generation').notNullable().defaultTo(0);
  });
  await create('grid_catalog', (t) => {
    t.integer('id').primary();
    t.string('version', 64).nullable().references('version').inTable('grid_editions');
    t.integer('revision').notNullable();
  });
  await k('grid_catalog').insert({ id: 1, revision: 0 }).onConflict('id').ignore();
  await create('grid_catalog_history', (t) => {
    t.integer('revision').primary();
    t.string('version', 64).notNullable().references('version').inTable('grid_editions');
    t.string('actor').notNullable();
    t.bigInteger('created_at').notNullable();
  });
  await create('grid_rosters', (t) => {
    t.string('hash', 64).primary();
    t.text('payload').notNullable();
  });
  await create('grid_puzzles', (t) => {
    t.string('id', 64).primary();
    t.string('day', 10).nullable();
    t.string('difficulty', 12).notNullable().defaultTo('normal');
    t.unique(['day', 'difficulty']);
    t.string('roster', 64).notNullable().references('hash').inTable('grid_rosters');
    t.text('payload').notNullable();
  });
  await create('grid_games', (t) => {
    t.uuid('id').primary();
    t.string('owner').notNullable();
    t.string('slot').nullable().unique();
    t.string('difficulty', 12).notNullable().defaultTo('normal');
    t.string('mode', 12).notNullable();
    t.string('day', 10).nullable();
    t.string('puzzle', 64).notNullable().references('id').inTable('grid_puzzles');
    t.text('moves').notNullable();
    t.integer('score').notNullable();
    t.boolean('finished').notNullable();
    t.integer('version').notNullable();
    t.bigInteger('created_at').notNullable();
    t.index(['owner', 'mode', 'created_at']);
    t.index(['day', 'finished']);
    t.index(['day', 'difficulty', 'finished']);
  });
  await k.raw(
    'CREATE INDEX IF NOT EXISTS grid_games_day_difficulty_finished_index ON grid_games (day, difficulty, finished)',
  );
  if (!(await k.schema.hasColumn('grid_puzzles', 'difficulty')))
    await k.transaction(async (tx) => {
      await tx.schema.alterTable('grid_puzzles', (t) => {
        t.string('difficulty', 12).notNullable().defaultTo('normal');
        t.dropUnique(['day']);
        t.unique(['day', 'difficulty']);
      });
    });
  if (!(await k.schema.hasColumn('grid_games', 'difficulty')))
    await k.schema.alterTable('grid_games', (t) =>
      t.string('difficulty', 12).notNullable().defaultTo('normal'),
    );
  if (!(await k.schema.hasColumn('grid_games', 'expires_at')))
    await k.transaction(async (tx) => {
      await tx.schema.alterTable('grid_games', (t) => {
        t.bigInteger('expires_at').nullable().index();
        t.bigInteger('left_at').nullable();
        t.uuid('replacement_id').nullable();
      });
      // Old games did not record their last move. Give live boards one full recovery window.
      await tx('grid_games').where({ mode: 'practice', finished: false }).whereNotNull('slot')
        .update({ expires_at: Date.now() + SINGLE_GAME_TTL_SECONDS * 1000 });
    });
  await create('grid_media', (t) => {
    t.string('hash', 64).primary();
    t.binary('bytes').notNullable();
  });
  await k.raw(
    'CREATE INDEX IF NOT EXISTS grid_games_practice_stats_idx ON grid_games (mode, finished, difficulty, score)',
  );
  await k.raw(
    'CREATE INDEX IF NOT EXISTS grid_games_daily_stats_idx ON grid_games (mode, difficulty, day, finished, score, slot) WHERE slot IS NOT NULL',
  );
  await k.raw(
    'CREATE INDEX IF NOT EXISTS grid_games_owner_stats_idx ON grid_games (owner, mode, difficulty, finished, day, score, slot)',
  );
  await k.raw(
    'CREATE INDEX IF NOT EXISTS grid_games_owner_daily_stats_idx ON grid_games (owner, mode, difficulty, day, finished, score, slot) WHERE slot IS NOT NULL',
  );
  await k.raw(
    'CREATE INDEX IF NOT EXISTS grid_games_owner_created_idx ON grid_games (owner, created_at, id)',
  );
}
