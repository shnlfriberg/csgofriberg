import { db } from '../db/knex';
import { lockRow, transaction } from '../card-link/transaction';
import { buildCatalog, defaults, publish } from './catalog';

// Install the reviewed starter rules in a migrated content database. Subsequent edits use the admin catalog.
async function bootstrap() {
  return transaction(async (k) => {
    const ptr = await lockRow(k, 'chain_catalog', { id: 1 });
    if (ptr.version) return { version: ptr.version, revision: ptr.revision, existing: true };
    const edition = await buildCatalog(k, defaults);
    const topics = edition.topics.filter((t) => t.enabled);
    if (!topics.length) throw Error('No prompts have 30 enabled distinct candidates');
    const version = await publish(k, edition, 'starter-catalog', ptr.revision);
    return {
      version,
      revision: ptr.revision + 1,
      topics: topics.length,
      uniquePeople: edition.people.length,
    };
  });
}
bootstrap()
  .then((result) => console.log(JSON.stringify(result)))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => db.destroy());
