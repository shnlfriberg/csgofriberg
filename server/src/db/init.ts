import { db } from './knex';
import { ensureSchema } from './schema';
import { seedPlayersIfEmpty } from './seedPlayers';

export { seedPlayersIfEmpty };

export async function initDb(instance = db): Promise<void> {
  await ensureSchema(instance);
  const seeded = await seedPlayersIfEmpty(instance);
  if (seeded) console.log(`[seed] 已导入 ${seeded} 名选手`);
}
