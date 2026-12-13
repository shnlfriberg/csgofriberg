import type { Knex } from 'knex';

const addedCounters = ['historical', 'routine', 'reference'] as const;

export const EMPTY_NEWS_VERSION = '00000000-0000-4000-8000-000000000000';

export const NEWS_FIELDS = [
  'news_id', 'url', 'original_title', 'published_date', 'title_zh', 'event_key', 'event_zh',
  'event_date', 'kind', 'importance', 'importance_reason', 'review_status', 'origin', 'body_evidence', 'body_verified_at',
  'body_review', 'body_review_reason', 'related_news_ids', 'occurrence_number', 'occurrence_scope',
] as const;

export const NEWS_REQUIRED_COLUMNS: Record<string, string[]> = {
  timeline_news_pointer: ['id', 'version', 'revision'],
  timeline_news_versions: [
    'version', 'actor', 'status', 'base_revision', 'created_at', 'expires_at', 'published_at',
    'next_chunk', 'received', 'added', 'changed', 'removed', 'import_mode', 'total', 'important', ...addedCounters, 'result_version', 'result_revision',
  ],
  timeline_news_rows: ['version', ...NEWS_FIELDS, 'digest'],
  timeline_news_chunks: ['version', 'chunk', 'digest'],
};

export async function ensureNewsSchema(instance: Knex) {
  if (!(await instance.schema.hasTable('timeline_news_versions'))) {
    await instance.schema.createTable('timeline_news_versions', (t) => {
      t.string('version', 36).primary();
      t.string('actor', 100).notNullable();
      t.string('status', 20).notNullable();
      t.integer('base_revision').notNullable();
      t.bigInteger('created_at').notNullable();
      t.bigInteger('expires_at').notNullable();
      t.bigInteger('published_at').nullable();
      t.integer('next_chunk').notNullable().defaultTo(0);
      t.integer('received').notNullable().defaultTo(0);
      t.integer('added').notNullable().defaultTo(0);
      t.integer('changed').notNullable().defaultTo(0);
      t.integer('removed').notNullable().defaultTo(0);
      t.string('import_mode', 12).notNullable().defaultTo('merge');
      t.integer('total').notNullable().defaultTo(0);
      t.integer('important').notNullable().defaultTo(0);
      for (const field of addedCounters) t.integer(field).notNullable().defaultTo(0);
      t.string('result_version', 36).nullable();
      t.integer('result_revision').nullable();
      t.index(['status', 'published_at']);
      t.index(['status', 'expires_at']);
    });
  } else {
    for (const field of addedCounters) {
      if (!(await instance.schema.hasColumn('timeline_news_versions', field))) {
        await instance.schema.alterTable('timeline_news_versions', (t) => t.integer(field).notNullable().defaultTo(0));
      }
    }
    if (!(await instance.schema.hasColumn('timeline_news_versions', 'import_mode'))) {
      await instance.schema.alterTable('timeline_news_versions', (t) => t.string('import_mode', 12).notNullable().defaultTo('merge'));
    }
    if (!(await instance.schema.hasColumn('timeline_news_versions', 'removed'))) {
      await instance.schema.alterTable('timeline_news_versions', (t) => t.integer('removed').notNullable().defaultTo(0));
    }
  }
  if (!(await instance.schema.hasTable('timeline_news_pointer'))) {
    await instance.schema.createTable('timeline_news_pointer', (t) => {
      t.integer('id').primary();
      t.string('version', 36).notNullable().references('version').inTable('timeline_news_versions');
      t.integer('revision').notNullable();
    });
  }
  if (!(await instance.schema.hasTable('timeline_news_rows'))) {
    await instance.schema.createTable('timeline_news_rows', (t) => {
      t.string('version', 36).notNullable().references('version').inTable('timeline_news_versions');
      t.integer('news_id').notNullable();
      t.text('url').notNullable();
      t.text('original_title').notNullable();
      t.string('published_date', 10).notNullable();
      t.text('title_zh').notNullable();
      t.string('event_key', 200).notNullable();
      t.text('event_zh').notNullable();
      t.string('event_date', 10).nullable();
      t.string('kind', 80).notNullable();
      t.string('importance', 12).notNullable();
      t.text('importance_reason').notNullable();
      t.string('review_status', 12).notNullable();
      t.string('origin', 200).notNullable();
      t.text('body_evidence').nullable();
      t.string('body_verified_at', 40).nullable();
      t.string('body_review', 20).nullable();
      t.text('body_review_reason').nullable();
      t.text('related_news_ids').nullable();
      t.integer('occurrence_number').nullable();
      t.text('occurrence_scope').nullable();
      t.string('digest', 64).notNullable();
      t.primary(['version', 'news_id']);
      t.index(['version', 'published_date', 'news_id']);
      t.index(['version', 'importance', 'published_date', 'news_id']);
      t.index(['version', 'event_date']);
      t.index(['version', 'event_key']);
    });
  } else {
    for (const field of ['body_evidence', 'body_verified_at']) {
      if (!(await instance.schema.hasColumn('timeline_news_rows', field))) {
        await instance.schema.alterTable('timeline_news_rows', (t) => {
          if (field === 'body_evidence') t.text(field).nullable();
          else t.string(field, 40).nullable();
        });
      }
    }
    for (const field of ['body_review', 'body_review_reason']) {
      if (!(await instance.schema.hasColumn('timeline_news_rows', field))) {
        await instance.schema.alterTable('timeline_news_rows', (t) => {
          if (field === 'body_review') t.string(field, 20).nullable();
          else t.text(field).nullable();
        });
      }
    }
    for (const field of ['related_news_ids', 'occurrence_number', 'occurrence_scope']) {
      if (!(await instance.schema.hasColumn('timeline_news_rows', field))) {
        await instance.schema.alterTable('timeline_news_rows', (t) => {
          if (field === 'occurrence_number') t.integer(field).nullable();
          else t.text(field).nullable();
        });
      }
    }
  }
  await instance.raw(
    'create index if not exists timeline_news_rows_body_review on timeline_news_rows (version, body_review, published_date, news_id)',
  );
  if (!(await instance.schema.hasTable('timeline_news_chunks'))) {
    await instance.schema.createTable('timeline_news_chunks', (t) => {
      t.string('version', 36).notNullable().references('version').inTable('timeline_news_versions');
      t.integer('chunk').notNullable();
      t.string('digest', 64).notNullable();
      t.primary(['version', 'chunk']);
    });
  }
  await instance.transaction(async (trx) => {
    await trx('timeline_news_versions').insert({
      version: EMPTY_NEWS_VERSION, actor: 'system', status: 'published', base_revision: 0,
      created_at: 0, expires_at: 0, published_at: 0,
    }).onConflict('version').ignore();
    await trx('timeline_news_pointer').insert({
      id: 1, version: EMPTY_NEWS_VERSION, revision: 0,
    }).onConflict('id').ignore();
  });
}
