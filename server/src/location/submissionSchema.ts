import type { Knex } from 'knex';

export const SUBMISSION_REQUIRED_COLUMNS: Record<string, string[]> = {
  location_submission_reviews: ['id', 'identity_key', 'request_hash', 'image_hash', 'decision', 'reason', 'review_note', 'reviewer_id', 'reviewed_at', 'question_id', 'audit'],
  location_submission_assets: ['id', 'submission_id', 'storage', 'image_url', 'thumbnail_url', 'public_image_url', 'public_thumbnail_url', 'bytes', 'state', 'created_at', 'due_at', 'attempts', 'last_error'],
  location_submission_limits: ['key', 'used'],
};

/** Existing public/history references take precedence over legacy quarantine. */
export async function legacySubmissionStorage(instance: Knex | Knex.Transaction, imageUrl: string, thumbnailUrl: string): Promise<'legacy' | 'legacy-shared'> {
  const tables = ['location_maps', 'location_questions', 'location_capture_drafts', 'location_versions', 'location_daily',
    'location_progress', 'location_results', 'location_replay_snapshots', 'location_result_outbox', 'location_progress_archive'];
  for (const table of tables) {
    if (await instance(table).where(q => q.where('payload', 'like', `%${imageUrl}%`).orWhere('payload', 'like', `%${thumbnailUrl}%`)).first())
      return 'legacy-shared';
  }
  return 'legacy';
}

/** Additive migration only: legacy JSON and files remain untouched. */
export async function ensureSubmissionSchema(instance: Knex): Promise<void> {
  if (!await instance.schema.hasTable('location_submission_reviews')) await instance.schema.createTable('location_submission_reviews', t => {
    t.string('id', 64).primary(); t.string('identity_key', 150).notNullable().index();
    t.string('request_hash', 64).notNullable(); t.string('image_hash', 64).notNullable().index();
    t.string('decision', 16).notNullable(); t.string('reason', 32).nullable(); t.string('review_note', 500).nullable();
    // Preserve attribution after account deletion; audit history is not an account FK.
    t.integer('reviewer_id').notNullable(); t.bigInteger('reviewed_at').notNullable();
    t.string('question_id', 64).nullable(); t.text('audit').notNullable();
  });
  if (!await instance.schema.hasTable('location_submission_assets')) await instance.schema.createTable('location_submission_assets', t => {
    t.string('id', 100).primary(); t.string('submission_id', 64).notNullable().index();
    t.string('storage', 16).notNullable(); t.string('image_url', 160).notNullable().index();
    t.string('thumbnail_url', 160).notNullable().index();
    t.string('public_image_url', 160).nullable().index(); t.string('public_thumbnail_url', 160).nullable().index();
    t.bigInteger('bytes').notNullable().defaultTo(0); t.string('state', 16).notNullable().index();
    t.bigInteger('created_at').notNullable(); t.bigInteger('due_at').notNullable().index();
    t.integer('attempts').notNullable().defaultTo(0); t.string('last_error', 500).nullable();
    t.index(['storage', 'state']);
  });
  if (!await instance.schema.hasTable('location_submission_limits')) await instance.schema.createTable('location_submission_limits', t => {
    t.string('key', 160).primary(); t.bigInteger('used').notNullable().defaultTo(0);
  });
  await instance('location_submission_limits').insert({ key: 'queue', used: 0 }).onConflict('key').ignore();
  // A permanent URL tombstone protects old public paths, including after review.
  // Bounded pages; no filesystem reads or destructive rewrites during migration.
  for (let offset = 0; ; offset += 200) {
    const rows = await instance('location_submissions').orderBy('id').select('id', 'payload', 'created_at').limit(200).offset(offset);
    for (const row of rows) {
      const value = JSON.parse(row.payload);
      if (!/^\/location-assets\/[a-f0-9-]{36}\.webp$/.test(value.imageUrl || '') ||
          !/^\/location-assets\/[a-f0-9-]{36}-thumb\.webp$/.test(value.thumbnailUrl || '')) continue;
      if (await instance('location_submission_assets').where({ id: `legacy-${row.id}` }).first('id')) continue;
      const storage = await legacySubmissionStorage(instance, value.imageUrl, value.thumbnailUrl);
      await instance('location_submission_assets').insert({ id: `legacy-${row.id}`, submission_id: row.id,
        storage, image_url: value.imageUrl, thumbnail_url: value.thumbnailUrl, bytes: 0,
        state: 'pending', created_at: Number(row.created_at), due_at: 0, attempts: 0,
      }).onConflict('id').ignore();
    }
    if (rows.length < 200) break;
  }
}
