import { Knex } from 'knex';
import { db } from './knex';
import { EXTERNAL_REQUIRED_COLUMNS } from './externalSubmissionSchema';
import { GAME_REQUIRED_COLUMNS } from '../games/schemas';

const REQUIRED_COLUMNS: Record<string, string[]> = {
  ...GAME_REQUIRED_COLUMNS,
  ...EXTERNAL_REQUIRED_COLUMNS,
  users: ['id', 'username', 'password_hash', 'role', 'token_version', 'leaderboard_hidden', 'matchmaking_restricted', 'email', 'email_verified_at', 'banned_at'],
  email_verifications: ['id', 'user_id', 'email', 'token_hash', 'expires_at'],
  password_resets: ['user_id', 'email', 'token_hash', 'token_version', 'attempts', 'expires_at'],
  guest_accounts: ['id', 'guest_key', 'guest_key_hash', 'display_id', 'banned_at'],
  api_tokens: ['scopes', 'id', 'name', 'token_hash', 'prefix', 'created_by_user_id', 'expires_at'],
  players: [
    'id',
    'nickname',
    'age',
    'major_championships',
    'major_appearances',
    'team_history',
    'is_enabled',
  ],
  difficulty_levels: ['key', 'sort_order', 'is_enabled'],
  player_difficulties: ['player_id', 'difficulty_key'],
  player_change_submissions: ['id', 'api_token_id', 'api_token_name', 'created_at'],
  player_change_items: [
    'id',
    'submission_id',
    'player_id',
    'player_nickname',
    'field',
    'old_value', 'observed_value',
    'new_value',
    'status',
    'handled_by_user_id',
    'handled_at',
    'created_at',
  ],
  games: ['id', 'session_id', 'user_id', 'guest_key', 'variant', 'guess_times', 'first_guess_player_id', 'status', 'question_count', 'soup_events', 'answer_snapshot'],
  match_records: [
    'id',
    'room_id',
    'db_type',
    'bo_type',
    'game_mode',
    'total_rounds',
    'relay_solved_rounds',
    'winner_id',
    'winner_key',
    'winner_team',
    'winner_keys',
    'finish_reason',
    'forfeited_key',
    'replay',
    'team_scores',
  ],
  match_players: [
    'id',
    'match_id',
    'player_key',
    'team',
    'is_winner',
    'is_eliminated',
    'elimination_reason',
    'winning_guess_sum',
    'winning_rounds',
  ],
  match_reports: [
    'id',
    'match_id',
    'reporter_key',
    'reported_key',
    'description',
    'status',
    'admin_note',
    'handled_by_user_id',
    'handled_at',
    'created_at',
  ],
  report_whitelist: ['identity_key', 'display_name', 'admin_note', 'created_by_user_id', 'created_at'],
  announcements: ['id', 'title', 'content', 'is_popup'],
  daily_challenges: [
    'id',
    'challenge_date',
    'difficulty_key',
    'target_player_id',
    'solved_count',
    'created_at',
  ],
  daily_challenge_attempts: [
    'id',
    'challenge_id',
    'identity_key',
    'user_id',
    'guest_key',
    'display_name',
    'status',
    'guess_count',
    'solve_order',
    'guesses',
    'guess_times',
    'created_at',
    'finished_at',
  ],
};

async function inspectExistingColumns(
  instance: Knex,
  requiredTables: string[],
): Promise<Map<string, Set<string>> | null> {
  const client = String(instance.client?.config?.client ?? '');

  if (client === 'pg' || client === 'postgresql') {
    const rows = await instance('information_schema.tables as t')
      .leftJoin('information_schema.columns as c', function () {
        this.on('c.table_schema', '=', 't.table_schema').andOn('c.table_name', '=', 't.table_name');
      })
      .whereRaw('t.table_schema = current_schema()')
      .whereIn('t.table_name', requiredTables)
      .select('t.table_name as tableName', 'c.column_name as columnName');
    const existing = new Map<string, Set<string>>();
    for (const row of rows as Array<{ tableName: string; columnName: string | null }>) {
      let cols = existing.get(row.tableName);
      if (!cols) {
        cols = new Set<string>();
        existing.set(row.tableName, cols);
      }
      if (row.columnName) cols.add(row.columnName);
    }
    return existing;
  }

  if (client === 'better-sqlite3' || client === 'sqlite3') {
    const existing = new Map<string, Set<string>>();
    try {
      const placeholders = requiredTables.map(() => '?').join(', ');
      const raw = await instance.raw(
        `select m.name as tableName, p.name as columnName
         from sqlite_master as m
         left join pragma_table_info(m.name) as p
         where m.type in ('table', 'view') and m.name in (${placeholders})`,
        requiredTables,
      );
      const rows: Array<{ tableName: string; columnName: string | null }> = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.rows)
          ? raw.rows
          : [];
      for (const row of rows) {
        let cols = existing.get(row.tableName);
        if (!cols) {
          cols = new Set<string>();
          existing.set(row.tableName, cols);
        }
        if (row.columnName) cols.add(row.columnName);
      }
      return existing;
    } catch {
      const tableRows = await instance('sqlite_master')
        .whereIn('type', ['table', 'view'])
        .whereIn('name', requiredTables)
        .select('name');
      const allowed = new Set(requiredTables);
      for (const row of tableRows as Array<{ name: string }>) {
        const table = String(row.name);
        if (!allowed.has(table)) continue;
        const raw = await instance.raw(`PRAGMA table_info("${table}")`);
        const infoRows: Array<{ name: string }> = Array.isArray(raw)
          ? raw
          : Array.isArray(raw?.rows)
            ? raw.rows
            : [];
        existing.set(table, new Set(infoRows.map((col) => String(col.name))));
      }
      return existing;
    }
  }

  return null;
}

/** Applications only verify the migrated schema; DDL remains owned by the migrate service. */
export async function assertDatabaseReady(instance: Knex = db): Promise<void> {
  await instance.raw('select 1');
  const requiredEntries = Object.entries(REQUIRED_COLUMNS);
  const existing = await inspectExistingColumns(
    instance,
    requiredEntries.map(([table]) => table),
  );
  const missing: string[] = [];
  if (existing) {
    for (const [table, columns] of requiredEntries) {
      const existingColumns = existing.get(table);
      if (!existingColumns) {
        missing.push(table);
        continue;
      }
      for (const column of columns) {
        if (!existingColumns.has(column)) missing.push(`${table}.${column}`);
      }
    }
  } else {
    for (const [table, columns] of requiredEntries) {
      if (!(await instance.schema.hasTable(table))) {
        missing.push(table);
        continue;
      }
      for (const column of columns) {
        if (!(await instance.schema.hasColumn(table, column))) missing.push(`${table}.${column}`);
      }
    }
  }
  if (missing.length) throw new Error(`DATABASE_SCHEMA_NOT_READY:${missing.join(',')}`);
}
