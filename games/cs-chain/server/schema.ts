import type { Knex } from 'knex';
import { isPg } from '../../../server/src/db/dialect';

export const CHAIN_COLUMNS = {
  chain_catalog: ['id', 'revision', 'version'],
  chain_editions: ['version', 'payload', 'created_at', 'actor'],
  chain_publications: ['revision', 'version', 'actor', 'created_at'],
  chain_eligibility: ['player_id', 'generation'],
  chain_rooms: ['id', 'code', 'status', 'due_at', 'payload'],
  chain_queue: ['owner', 'joined_at', 'expires_at', 'ticket', 'payload'],
  chain_games: [
    'id',
    'version',
    'topic',
    'scene',
    'room_id',
    'slot',
    'deadline',
    'finished',
    'created_at',
    'payload',
  ],
  chain_seats: ['game_id', 'side', 'owner', 'career_owner', 'name', 'score', 'outcome'],
  chain_moves: [
    'game_id',
    'request_id',
    'side',
    'turn',
    'player_id',
    'person',
    'accepted',
    'nickname',
    'verdict',
    'at',
    'remaining',
  ],
};
export async function ensureChainSchema(k: Knex) {
  async function create(name: string, columns: (t: Knex.CreateTableBuilder) => void) {
    if (!(await k.schema.hasTable(name))) await k.schema.createTable(name, columns);
  }
  await create('chain_catalog', (t) => {
    t.integer('id').primary();
    t.integer('revision').notNullable();
    t.string('version', 64);
  });
  await k('chain_catalog').insert({ id: 1, revision: 0 }).onConflict('id').ignore();
  await create('chain_editions', (t) => {
    t.string('version', 64).primary();
    t.text('payload').notNullable();
    t.bigInteger('created_at').notNullable();
    t.string('actor').notNullable();
  });
  await create('chain_publications', (t) => {
    t.integer('revision').primary();
    t.string('version', 64).notNullable();
    t.string('actor').notNullable();
    t.bigInteger('created_at').notNullable();
  });
  await create('chain_eligibility', (t) => {
    t.integer('player_id').primary();
    t.integer('generation').notNullable();
  });
  // A disable followed by an immediate re-enable must still invalidate the old game's answer.
  const bump =
    'INSERT INTO chain_eligibility(player_id,generation) VALUES(NEW.id,1) ON CONFLICT(player_id) DO UPDATE SET generation=chain_eligibility.generation+1';
  if (isPg(k)) {
    await k.raw(
      'CREATE OR REPLACE FUNCTION chain_mark_disabled() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ' +
        bump +
        '; RETURN NEW; END $$',
    );
    await k.raw('DROP TRIGGER IF EXISTS chain_player_disabled ON players');
    await k.raw(
      'CREATE TRIGGER chain_player_disabled AFTER UPDATE OF is_enabled ON players FOR EACH ROW WHEN (OLD.is_enabled AND NOT NEW.is_enabled) EXECUTE FUNCTION chain_mark_disabled()',
    );
  } else
    await k.raw(
      'CREATE TRIGGER IF NOT EXISTS chain_player_disabled AFTER UPDATE OF is_enabled ON players WHEN OLD.is_enabled=1 AND NEW.is_enabled=0 BEGIN ' +
        bump +
        '; END',
    );
  await create('chain_rooms', (t) => {
    t.uuid('id').primary();
    t.string('code', 5).unique();
    t.string('status').notNullable().index();
    t.bigInteger('due_at').notNullable().index();
    t.text('payload').notNullable();
  });
  await k.raw('CREATE INDEX IF NOT EXISTS chain_rooms_status_index ON chain_rooms (status)');
  await create('chain_queue', (t) => {
    t.string('owner').primary();
    t.bigInteger('joined_at').notNullable().index();
    t.bigInteger('expires_at').notNullable().index();
    t.uuid('ticket').notNullable();
    t.text('payload').notNullable();
  });
  await create('chain_games', (t) => {
    t.uuid('id').primary();
    t.string('version', 64).notNullable().references('version').inTable('chain_editions');
    t.string('topic').notNullable();
    t.string('scene').notNullable();
    t.uuid('room_id').index();
    t.string('slot').unique();
    t.bigInteger('deadline').notNullable();
    t.boolean('finished').notNullable();
    t.bigInteger('created_at').notNullable();
    t.text('payload').notNullable();
    t.index(['finished', 'deadline']);
  });
  await create('chain_seats', (t) => {
    t.uuid('game_id').references('id').inTable('chain_games').notNullable();
    t.integer('side').notNullable();
    t.string('owner').notNullable();
    t.string('career_owner').notNullable().index();
    t.string('name').notNullable();
    t.integer('score').notNullable().defaultTo(0);
    t.string('outcome');
    t.primary(['game_id', 'side']);
    t.unique(['game_id', 'owner']);
  });
  await create('chain_moves', (t) => {
    t.uuid('game_id').notNullable().references('id').inTable('chain_games');
    t.uuid('request_id').notNullable();
    t.integer('side').notNullable();
    t.integer('turn').notNullable();
    t.integer('player_id').notNullable();
    t.string('person');
    t.string('accepted');
    t.string('nickname').notNullable();
    t.string('verdict').notNullable();
    t.bigInteger('at').notNullable();
    t.integer('remaining').notNullable();
    t.primary(['game_id', 'request_id']);
    t.unique(['game_id', 'accepted']);
  });
  await k.raw('CREATE INDEX IF NOT EXISTS chain_games_stats_covering_idx ON chain_games (finished, scene, id)');
  await k.raw('CREATE INDEX IF NOT EXISTS chain_seats_stats_covering_idx ON chain_seats (game_id, score, outcome)');
  await k.raw('CREATE INDEX IF NOT EXISTS chain_seats_career_stats_idx ON chain_seats (career_owner, game_id, score, outcome)');
}
