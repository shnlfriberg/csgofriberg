import knex, { Knex } from 'knex';
import path from 'path';
import fs from 'fs';
import { config } from '../config';

function buildConfig(): Knex.Config {
  if (config.dbClient === 'pg') {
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
          conn.query("SET statement_timeout = '15s'; SET idle_in_transaction_session_timeout = '30s';", (err) => {
            done(err, conn);
          });
        },
      },
      acquireConnectionTimeout: config.dbAcquireTimeoutMs,
    };
  }
  const file = path.isAbsolute(config.dbUrl)
    ? config.dbUrl
    : path.resolve(__dirname, '../..', config.dbUrl);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return {
    client: 'better-sqlite3',
    connection: { filename: file },
    useNullAsDefault: true,
  };
}

export const db = knex(buildConfig());
