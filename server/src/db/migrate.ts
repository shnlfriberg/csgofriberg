import { initDb } from './init';
import { createMigrationDb } from './knex';
import { assertDatabaseReady } from './ready';

async function migrate() {
  const instance = createMigrationDb();
  try {
    await initDb(instance);
    await assertDatabaseReady(instance);
    console.log('[migrate] 数据库结构已就绪');
  } finally {
    await instance.destroy();
  }
}

migrate().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
