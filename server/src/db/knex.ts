import knex, { Knex } from 'knex';
import path from 'path';
import fs from 'fs';
import { config } from '../config';
import { serverRoot } from '../paths';

function buildConfig(role: 'app' | 'migrate'): Knex.Config {
  if (config.dbClient === 'pg') {
    const timeouts = role === 'migrate'
      ? "SET statement_timeout = '5min'; SET lock_timeout = '15s';"
      : "SET statement_timeout = '15s';";
    return {
      client: 'pg',
      connection: config.dbUrl,
      pool: {
        min: config.dbPoolMin,
        max: config.dbPoolMax,
        afterCreate(
          conn: { query: (sql: string, cb: (err?: Error | null) => void) => void },
          done: (err: Error | null | undefined, conn: unknown) => void,
        ) {
          conn.query(`${timeouts} SET idle_in_transaction_session_timeout = '30s';`, (err) => {
            done(err, conn);
          });
        },
      },
      acquireConnectionTimeout: config.dbAcquireTimeoutMs,
    };
  }
  const file = path.isAbsolute(config.dbUrl)
    ? config.dbUrl
    : path.resolve(serverRoot, config.dbUrl);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return {
    client: 'better-sqlite3',
    connection: { filename: file },
    useNullAsDefault: true,
  };
}

export const db = knex(buildConfig('app'));

export function createMigrationDb(): Knex {
  return knex(buildConfig('migrate'));
}
