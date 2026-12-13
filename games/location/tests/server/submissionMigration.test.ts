import knex from 'knex';
import { describe, expect, it } from 'vitest';
import { ensureSchema } from '../../../../server/src/db/schema';
import { assertDatabaseReady } from '../../../../server/src/db/ready';
import { ensureSubmissionSchema, SUBMISSION_REQUIRED_COLUMNS } from '../../server/submissionSchema';
import { LOCATION_TABLES } from '../../server/maintenance/reset';

describe('additive submission security migration', () => {
  it('registers legacy private/public boundaries without rewriting payloads, history, contributions, or files', async () => {
    const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    try {
      await ensureSchema(db);
      for (const table of Object.keys(SUBMISSION_REQUIRED_COLUMNS).reverse()) await db.schema.dropTable(table);
      const imageUrl = '/location-assets/11111111-1111-4111-8111-111111111111.webp';
      const thumbnailUrl = imageUrl.replace('.webp', '-thumb.webp');
      const payload = JSON.stringify({ id: 'legacy', imageUrl, thumbnailUrl, note: 'preserve exact text', unknown: { retained: true } }, null, 2);
      const row = { id: 'legacy', identity_key: 'g:unchanged', user_id: null, guest_key: 'unchanged', name: 'Guest',
        image_hash: 'a'.repeat(64), request_hash: 'b'.repeat(64), created_at: 1, payload };
      await db('location_submissions').insert(row);
      const sharedImage = '/location-assets/22222222-2222-4222-8222-222222222222.webp';
      await db('location_submissions').insert({ ...row, id: 'shared', image_hash: 'c'.repeat(64), payload: JSON.stringify({
        id: 'shared', imageUrl: sharedImage, thumbnailUrl: sharedImage.replace('.webp', '-thumb.webp') }) });
      const history = JSON.stringify({ keep: sharedImage });
      await db('location_versions').insert({ key: 'legacy-public-reference', payload: history });
      await db('location_contributions').insert({ id: 'accepted-legacy', identity_key: 'g:unchanged', user_id: null,
        guest_key: 'unchanged', name: 'Guest', question_id: 'old-question', request_hash: 'd'.repeat(64), accepted_at: 2 });
      const contribution = await db('location_contributions').where({ id: 'accepted-legacy' }).first();
      await ensureSubmissionSchema(db); await ensureSubmissionSchema(db);
      expect(await db('location_submissions').where({ id: 'legacy' }).first()).toEqual(row);
      expect((await db('location_versions').where({ key: 'legacy-public-reference' }).first()).payload).toBe(history);
      expect(await db('location_contributions').where({ id: 'accepted-legacy' }).first()).toEqual(contribution);
      expect(await db('location_submission_assets').where({ id: 'legacy-legacy' }).first()).toMatchObject({ storage: 'legacy', state: 'pending', image_url: imageUrl });
      expect(await db('location_submission_assets').where({ id: 'legacy-shared' }).first()).toMatchObject({ storage: 'legacy-shared', state: 'pending', image_url: sharedImage });
      expect(await db('location_submission_reviews')).toHaveLength(0);
      for (const table of Object.keys(SUBMISSION_REQUIRED_COLUMNS)) expect(LOCATION_TABLES).toContain(table);
      await expect(assertDatabaseReady(db)).resolves.toBeUndefined();
    } finally { await db.destroy(); }
  });
});
