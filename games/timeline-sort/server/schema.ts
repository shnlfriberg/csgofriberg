import type { Knex } from 'knex';
import { SINGLE_GAME_TTL_SECONDS } from '../../../server/src/services/singleGameStore';
import { upgradeTimelineRoomCodes } from './roomCodes';
import { seedCatalog } from './catalog';
export const TIMELINE_COLUMNS: Record<string, string[]> = {
  timeline_media: ['hash', 'bytes', 'actor', 'created_at'],
  timeline_releases: ['version', 'payload', 'summary', 'actor', 'created_at'],
  timeline_career_events: ['game_id', 'player_id', 'source_id', 'date', 'cn', 'en', 'url'],
  timeline_catalog: ['id', 'version', 'revision', 'entry_enabled', 'games_enabled'],
  timeline_changes: ['id', 'version', 'previous', 'actor', 'created_at'],
  timeline_daily: ['slot', 'deck'],
  timeline_rooms: ['id', 'code', 'status', 'deadline', 'payload'],
  timeline_games: [
    'id',
    'owner',
    'user_id',
    'display_name',
    'mode',
    'scene',
    'slot',
    'day',
    'room_id',
    'status',
    'deck',
    'answer',
    'series_result',
    'score',
    'pairs',
    'size',
    'created_at',
    'finished_at', 'expires_at', 'solo_left_at', 'solo_draft', 'replacement_id',
  ],
};
export async function ensureTimelineSchema(k: Knex) {
  async function create(name: string, columns: (t: Knex.CreateTableBuilder) => void) {
    if (!(await k.schema.hasTable(name))) await k.schema.createTable(name, columns);
  }
  await create('timeline_releases', (t) => {
    t.string('version', 64).primary();
    t.text('payload').notNullable();
    t.text('summary').notNullable();
    t.string('actor').notNullable();
    t.bigInteger('created_at').notNullable();
  });
  await create('timeline_catalog', (t) => {
    t.integer('id').primary();
    t.string('version', 64).notNullable().references('version').inTable('timeline_releases');
    t.integer('revision').notNullable();
  });
  await create('timeline_changes', (t) => {
    t.increments('id');
    t.string('version', 64).notNullable();
    t.string('previous', 64).notNullable();
    t.string('actor').notNullable();
    t.bigInteger('created_at').notNullable();
  });
  await create('timeline_daily', (t) => {
    t.string('slot').primary();
    t.text('deck').notNullable();
  });
  await create('timeline_rooms', (t) => {
    t.string('id', 36).primary();
    t.string('code', 5).notNullable().unique();
    t.string('status').notNullable();
    t.bigInteger('deadline').notNullable();
    t.text('payload').notNullable();
    t.index(['status', 'deadline']);
  });
  await upgradeTimelineRoomCodes(k);
  await create('timeline_games', (t) => {
    t.string('id', 36).primary();
    t.string('owner').notNullable();
    t.integer('user_id').nullable();
    t.string('display_name').notNullable();
    t.string('mode').notNullable();
    t.string('scene').notNullable();
    t.string('slot').nullable().unique();
    t.string('day', 10).nullable();
    t.string('room_id', 36).nullable();
    t.string('status').notNullable();
    t.text('deck').notNullable();
    t.text('answer').nullable();
    t.text('series_result').nullable();
    t.integer('score').nullable();
    t.integer('pairs').nullable();
    t.integer('size').notNullable();
    t.bigInteger('created_at').notNullable();
    t.bigInteger('finished_at').nullable();
    t.bigInteger('expires_at').nullable();
    t.bigInteger('solo_left_at').nullable();
    t.text('solo_draft').nullable();
    t.string('replacement_id', 36).nullable();
    t.index(['owner', 'status', 'finished_at']);
    t.index(['owner', 'scene', 'mode', 'size', 'created_at']);
    t.index(['scene', 'day', 'mode', 'status', 'score']);
    t.index(['scene', 'day', 'mode', 'size', 'status', 'score', 'finished_at', 'id']);
    t.index(['room_id', 'status']);
  });
  if (!(await k.schema.hasColumn('timeline_games', 'series_result')))
    await k.schema.alterTable('timeline_games', (t) => t.text('series_result').nullable());
  for (const column of ['expires_at', 'solo_left_at', 'solo_draft', 'replacement_id']) {
    if (await k.schema.hasColumn('timeline_games', column)) continue;
    await k.schema.alterTable('timeline_games', t => {
      if (column === 'solo_draft') t.text(column).nullable();
      else if (column === 'replacement_id') t.string(column, 36).nullable();
      else t.bigInteger(column).nullable();
    });
  }
  await k('timeline_games').where({ scene: 'practice', status: 'playing' }).whereNull('expires_at')
    .update({ expires_at: Date.now() + SINGLE_GAME_TTL_SECONDS * 1000 });
  await k.raw('create index if not exists timeline_solo_expiry on timeline_games (expires_at)');
  for (const flag of ['entry_enabled', 'games_enabled'])
    if (!(await k.schema.hasColumn('timeline_catalog', flag)))
      await k.schema.alterTable('timeline_catalog', (t) => t.boolean(flag).notNullable().defaultTo(true));
  await create('timeline_career_events', (t) => {
    t.string('game_id', 36).notNullable().references('id').inTable('timeline_games');
    t.integer('player_id').notNullable();
    t.string('source_id', 200).notNullable();
    t.string('date', 10).notNullable();
    t.text('cn').notNullable();
    t.text('en').notNullable();
    t.text('url').nullable();
    t.primary(['game_id', 'player_id', 'source_id']);
    t.index(['player_id', 'date']);
  });
  await create('timeline_media', (t) => {
    t.string('hash', 64).primary();
    t.binary('bytes').notNullable();
    t.string('actor').notNullable();
    t.bigInteger('created_at').notNullable();
  });
  await k.raw(
    'create index if not exists timeline_game_account_history on timeline_games (user_id, status, finished_at)',
  );
  await k.raw('create index if not exists timeline_game_active_scene on timeline_games (status,scene)');
  await k.raw(
    'create index if not exists timeline_game_daily_board on timeline_games (scene, day, mode, size, status, score, finished_at, id)',
  );
  await k.raw(
    'create index if not exists timeline_game_recent_practice on timeline_games (owner, scene, mode, size, created_at)',
  );
  await k.raw(
    'create index if not exists timeline_games_global_stats_idx on timeline_games (status, mode, size, scene, score, pairs)',
  );
  await k.raw(
    'create index if not exists timeline_games_user_stats_idx on timeline_games (user_id, status, mode, size, scene, score, pairs)',
  );
  await k.raw(
    'create index if not exists timeline_games_owner_stats_idx on timeline_games (owner, user_id, status, mode, size, scene, score, pairs)',
  );
  await k.raw(
    'create index if not exists timeline_games_user_finished_idx on timeline_games (user_id, finished_at, id)',
  );
  await k.raw(
    'create index if not exists timeline_games_owner_finished_idx on timeline_games (owner, user_id, finished_at, id)',
  );
  await seedCatalog(k);
}
