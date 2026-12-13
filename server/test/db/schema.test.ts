import knex from 'knex';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureSchema } from '../../src/db/schema';

const instances: ReturnType<typeof knex>[] = [];

afterEach(async () => {
  await Promise.all(instances.splice(0).map((instance) => instance.destroy()));
});

function createInstance() {
  const instance = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
  });
  instances.push(instance);
  return instance;
}

describe('database schema initialization', () => {
  it('upgrades legacy databases without losing sync history on rerun', async () => {
    const instance = createInstance();
    await ensureSchema(instance);
    await instance.schema.dropTable('scraper_runs');
    await ensureSchema(instance);
    const row = { token_id: 1, run_id: 'one', started_at: 1, finished_at: null, summary: '{}' };
    await instance('scraper_runs').insert(row);
    await ensureSchema(instance);
    expect(await instance('scraper_runs').first()).toMatchObject(row);
  });
  it('adds list projections while preserving historical payloads on repeated migration', async () => {
    const instance = createInstance(); await ensureSchema(instance);
    await instance.schema.alterTable('match_records', t => t.dropColumn('team_scores'));
    await instance.schema.alterTable('card_participants', t => t.dropColumn('replay_summary'));
    await instance('match_records').insert({ room_id: 'projection-legacy', replay: '[{"keep":"original"}]' });
    await instance('card_results').insert({ match_id: 'projection-card', created_at: 1, payload: '{"keep":"immutable"}' });
    await instance('card_participants').insert({ match_id: 'projection-card', identity_key: 'g:legacy',
      variant: 'unlimited', scene: 'practice', solved: 0, hops: 0, elapsed: 0 });
    await ensureSchema(instance); await ensureSchema(instance);
    expect(await instance('match_records').first('replay', 'team_scores')).toEqual({ replay: '[{"keep":"original"}]', team_scores: null });
    expect((await instance('card_results').first()).payload).toBe('{"keep":"immutable"}');
    expect((await instance('card_participants').first()).replay_summary).toBeNull();
  });
  it('adds recovery storage idempotently while preserving accounts and binding codes', async () => {
    const instance = createInstance(); await ensureSchema(instance);
    await instance.schema.dropTable('password_resets');
    const [user] = await instance('users').insert({ username: 'recovery-legacy', password_hash: 'keep', email: 'keep@example.com' }).returning('*');
    await instance('email_verifications').insert({ user_id: user.id, email: user.email, token_hash: 'keep-binding-code', expires_at: '2099-01-01' });
    await ensureSchema(instance); await ensureSchema(instance);
    expect(await instance('users').where({ id: user.id }).first()).toEqual(user);
    expect((await instance('email_verifications').first()).token_hash).toBe('keep-binding-code');
    expect(await instance.schema.hasColumn('password_resets', 'attempts')).toBe(true);
  });
  it('adds durable submission receipts and scopes without changing existing tokens or review values', async () => {
    const instance = createInstance();
    await ensureSchema(instance);
    await instance.schema.dropTable('external_submission_requests');
    await instance.schema.alterTable('api_tokens', t => t.dropColumn('scopes'));
    await instance.schema.alterTable('player_change_items', t => t.dropColumn('observed_value'));
    const [user] = await instance('users').insert({ username: 'scope-legacy', role: 'admin', password_hash: 'keep' }).returning('id');
    const [token] = await instance('api_tokens').insert({ name: 'keep-token', token_hash: 'unchanged-hash', prefix: 'keep', created_by_user_id: user.id, expires_at: '2099-01-01' }).returning('id');
    const before = await instance('api_tokens').where({ id: token.id }).first();
    await ensureSchema(instance); await ensureSchema(instance);
    expect(await instance('api_tokens').where({ id: token.id }).first()).toEqual({ ...before, scopes: null });
    expect(await instance.schema.hasColumn('player_change_items', 'observed_value')).toBe(true);
    expect(await instance('external_submission_requests').count({ count: '*' }).first()).toMatchObject({ count: 0 });
  });

  it('upgrades legacy games without altering their results', async () => {
    const instance = createInstance();
    await ensureSchema(instance);
    await instance.schema.alterTable('games', (table) => {
      table.dropColumn('question_count'); table.dropColumn('soup_events'); table.dropColumn('answer_snapshot');
    });
    const [player] = await instance('players').insert({ nickname: 'legacy', nationality: '瑞典', age: 25 }).returning('id');
    await instance('games').insert({ session_id: 'legacy-game', target_player_id: player.id, mode: 'easy', status: 'won', guess_count: 3 });
    await ensureSchema(instance);
    await ensureSchema(instance);
    expect(await instance('games').where({ session_id: 'legacy-game' }).first()).toMatchObject({
      variant: 'classic', status: 'won', guess_count: 3, question_count: 0, soup_events: null, answer_snapshot: null,
    });
  });

  it('creates the current schema and remains idempotent', async () => {
    const instance = createInstance();
    await instance.schema.createTable('guest_accounts', (table) => {
      table.increments('id').primary();
      table.string('guest_key', 64).notNullable().unique();
      table.string('guest_key_hash', 128).notNullable().unique();
      table.string('display_id', 16).notNullable();
      table.timestamp('banned_at').nullable();
      table.boolean('matchmaking_restricted').notNullable().defaultTo(false);
      table.timestamp('created_at').notNullable().defaultTo(instance.fn.now());
      table.timestamp('last_seen_at').notNullable().defaultTo(instance.fn.now());
    });

    await ensureSchema(instance);
    await ensureSchema(instance);

    expect(await instance.schema.hasTable('users')).toBe(true);
    expect(await instance.schema.hasTable('guest_accounts')).toBe(true);
    expect(await instance.schema.hasTable('players')).toBe(true);
    expect(await instance.schema.hasTable('difficulty_levels')).toBe(true);
    expect(await instance.schema.hasTable('player_difficulties')).toBe(true);
    expect(await instance.schema.hasTable('games')).toBe(true);
    expect(await instance.schema.hasTable('match_records')).toBe(true);
    expect(await instance.schema.hasTable('match_players')).toBe(true);
    expect(await instance.schema.hasTable('match_reports')).toBe(true);
    expect(await instance.schema.hasTable('report_whitelist')).toBe(true);
    expect(await instance.schema.hasTable('announcements')).toBe(true);
    expect(await instance.schema.hasTable('daily_challenges')).toBe(true);
    expect(await instance.schema.hasTable('daily_challenge_attempts')).toBe(true);
    expect(await instance.schema.hasColumn('guest_accounts', 'matchmaking_restricted')).toBe(false);

    expect(await instance.schema.hasColumn('players', 'age')).toBe(true);
    expect(await instance.schema.hasColumn('players', 'team_history')).toBe(true);
    expect(await instance.schema.hasColumn('games', 'first_guess_player_id')).toBe(true);
    expect(await instance.schema.hasColumn('games', 'variant')).toBe(true);
    for (const column of ['question_count', 'soup_events', 'answer_snapshot']) {
      expect(await instance.schema.hasColumn('games', column)).toBe(true);
    }
    expect(await instance.schema.hasColumn('games', 'guess_times')).toBe(true);
    expect(await instance.schema.hasColumn('match_records', 'winner_key')).toBe(true);
    expect(await instance.schema.hasColumn('match_records', 'finish_reason')).toBe(true);
    expect(await instance.schema.hasColumn('match_records', 'game_mode')).toBe(true);
    expect(await instance.schema.hasColumn('match_records', 'total_rounds')).toBe(true);
    expect(await instance.schema.hasColumn('match_records', 'relay_solved_rounds')).toBe(true);
    expect(await instance.schema.hasColumn('match_players', 'winning_guess_sum')).toBe(true);
    expect(await instance.schema.hasColumn('match_players', 'is_eliminated')).toBe(true);
    expect(await instance.schema.hasColumn('match_players', 'elimination_reason')).toBe(true);
    expect(await instance.schema.hasColumn('announcements', 'is_popup')).toBe(true);
    expect(await instance.schema.hasColumn('daily_challenges', 'target_player_id')).toBe(true);
    expect(await instance.schema.hasColumn('daily_challenges', 'solved_count')).toBe(true);
    expect(await instance.schema.hasColumn('daily_challenge_attempts', 'guess_count')).toBe(true);
    expect(await instance.schema.hasColumn('daily_challenge_attempts', 'solve_order')).toBe(true);

    const difficulties = await instance('difficulty_levels').orderBy('sort_order').pluck('key');
    expect(difficulties).toEqual(['beginner', 'easy', 'normal']);
  });

  it('backfills solve order when upgrading existing daily challenge tables', async () => {
    const instance = createInstance();
    await instance.schema.createTable('daily_challenges', (table) => {
      table.increments('id').primary();
      table.string('challenge_date', 10).notNullable();
      table.string('difficulty_key', 32).notNullable();
      table.integer('target_player_id').notNullable();
      table.timestamp('created_at').notNullable().defaultTo(instance.fn.now());
    });
    await instance.schema.createTable('daily_challenge_attempts', (table) => {
      table.increments('id').primary();
      table.integer('challenge_id').notNullable();
      table.string('identity_key', 80).notNullable();
      table.integer('user_id').nullable();
      table.string('guest_key', 64).nullable();
      table.string('display_name', 32).notNullable();
      table.string('status', 16).notNullable();
      table.integer('guess_count').notNullable();
      table.text('guesses').notNullable().defaultTo('[]');
      table.text('guess_times').notNullable().defaultTo('[]');
      table.timestamp('created_at').notNullable().defaultTo(instance.fn.now());
      table.timestamp('finished_at').notNullable().defaultTo(instance.fn.now());
    });
    await instance('daily_challenges').insert({
      id: 1,
      challenge_date: '2026-08-11',
      difficulty_key: 'beginner',
      target_player_id: 1,
    });
    await instance('daily_challenge_attempts').insert([
      {
        id: 1,
        challenge_id: 1,
        identity_key: 'g:later',
        display_name: 'later',
        status: 'won',
        guess_count: 2,
        finished_at: new Date('2026-08-11T00:00:02.000Z'),
      },
      {
        id: 2,
        challenge_id: 1,
        identity_key: 'g:first',
        display_name: 'first',
        status: 'won',
        guess_count: 3,
        finished_at: new Date('2026-08-11T00:00:01.000Z'),
      },
      {
        id: 3,
        challenge_id: 1,
        identity_key: 'g:lost',
        display_name: 'lost',
        status: 'lost',
        guess_count: 8,
        finished_at: new Date('2026-08-11T00:00:03.000Z'),
      },
    ]);

    await ensureSchema(instance);

    const attempts = await instance('daily_challenge_attempts')
      .orderBy('id')
      .select('id', 'solve_order');
    expect(attempts.map((row) => ({
      id: Number(row.id),
      solveOrder: row.solve_order == null ? null : Number(row.solve_order),
    }))).toEqual([
      { id: 1, solveOrder: 2 },
      { id: 2, solveOrder: 1 },
      { id: 3, solveOrder: null },
    ]);
    expect(Number((await instance('daily_challenges').where({ id: 1 }).first()).solved_count)).toBe(2);
  });

  it('backfills classic match total rounds from the existing BO format', async () => {
    const instance = createInstance();
    await instance.schema.createTable('match_records', (table) => {
      table.increments('id').primary();
      table.string('room_id', 64).notNullable().unique();
      table.string('db_type', 16).notNullable().defaultTo('easy');
      table.integer('bo_type').notNullable().defaultTo(3);
      table.integer('winner_id').nullable();
      table.text('players').notNullable().defaultTo('[]');
      table.timestamp('created_at').notNullable().defaultTo(instance.fn.now());
    });
    await instance('match_records').insert({ room_id: 'classic-bo5', bo_type: 5 });

    await ensureSchema(instance);

    const match = await instance('match_records').where({ room_id: 'classic-bo5' }).first();
    expect(match.game_mode).toBe('classic');
    expect(Number(match.total_rounds)).toBe(5);
    expect(Number(match.relay_solved_rounds)).toBe(0);
  });

  it('resumes a partial rounds backfill without rewriting correct matches or relay games', async () => {
    const instance = createInstance();
    await ensureSchema(instance);
    await instance.raw(`
      with recursive records(id) as (
        select 1 union all select id + 1 from records where id < 2001
      )
      insert into match_records (id, room_id, game_mode, bo_type, total_rounds, replay)
      select id * 2, 'history-' || id, case when id = 2 then 'relay' else 'classic' end,
             case when id in (1, 2, 2001) then 5 else 3 end, 3, '[{"keep":true}]'
      from records
    `);
    await instance.raw(`create trigger interrupt_rounds before update of total_rounds on match_records
      when old.id = 4002 begin select raise(abort, 'interrupted backfill'); end`);
    await expect(ensureSchema(instance)).rejects.toThrow('interrupted backfill');
    expect(await instance('match_records').whereIn('id', [2, 4, 4002]).orderBy('id').pluck('total_rounds'))
      .toEqual([5, 3, 3]);
    await instance.raw('drop trigger interrupt_rounds');
    await instance.raw(`create trigger protect_rounds before update of total_rounds on match_records
      when old.total_rounds = old.bo_type or old.game_mode <> 'classic'
      begin select raise(abort, 'unexpected rewrite'); end`);
    await ensureSchema(instance);
    expect(await instance('match_records').where({ id: 4002 }).first('total_rounds', 'replay'))
      .toEqual({ total_rounds: 5, replay: '[{"keep":true}]' });
    const updates: string[] = [];
    instance.on('query', ({ sql }) => {
      if (/^update [`"]match_records[`"] /i.test(sql)) updates.push(sql);
    });
    await ensureSchema(instance);
    expect(updates).toEqual([]);
  });
});
