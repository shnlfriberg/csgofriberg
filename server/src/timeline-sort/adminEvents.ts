import { Router } from 'express';
import { z } from 'zod';
import { lockRow, transaction } from '../card-link/transaction';
import { db } from '../db/knex';
import { asyncHandler, HttpError, validateBody, validateParams, validateQuery } from '../middleware/common';
import { newsImportance } from '../timeline-news/importance';
import { changeCatalogIn, inspectPlayerManifest, loadRelease } from './catalog';
import { cardSchema, difficulties, playable, type SourceCard } from './rules';

export const eventQuery = z.object({
  q: z.string().trim().max(600).default(''),
  importance: z.union([newsImportance, z.literal('ungraded')]).optional(),
  status: z.enum(['enabled', 'disabled']).optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
}).strict();

const revisionBody = z.object({ revision: z.number().int().positive() }).strict();
const eventId = z.object({ id: cardSchema.shape.id });
export const eventPatch = revisionBody.extend({
  text_cn: cardSchema.shape.text_cn.optional(),
  text_en: cardSchema.shape.text_en.optional(),
  date: cardSchema.shape.date.optional(),
  importance: newsImportance.optional(),
  enabled: z.boolean().optional(),
}).refine(body => Object.keys(body).some(key => key !== 'revision'));

function eventRow(card: SourceCard) {
  const { id, text_cn, text_en, date, category, news_url } = card;
  return { id, text_cn, text_en, date, category, news_url, importance: card.importance ?? null, enabled: card.enabled !== false };
}

export async function listEvents(query: z.output<typeof eventQuery>) {
  const current = await db('timeline_catalog').where({ id: 1 }).first('version', 'revision');
  const { cards } = await loadRelease(db, current.version);
  const terms = query.q.toLowerCase().split(/\s+/u).filter(Boolean);
  const matches = cards.filter(card => {
    if (query.importance && (card.importance ?? 'ungraded') !== query.importance) return false;
    if (query.status && (card.enabled !== false) !== (query.status === 'enabled')) return false;
    if (!terms.length) return true;
    const text = [card.id, card.text_cn, card.text_en, card.date, card.category, card.event_key,
      card.news_url, card.news_source_id, ...card.entities, ...(card.subject_names ?? [])].join(' ').toLowerCase();
    return terms.every(term => text.includes(term));
  });
  matches.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id, 'en'));
  const offset = (query.page - 1) * query.pageSize;
  return {
    version: current.version, revision: Number(current.revision), page: query.page, pageSize: query.pageSize,
    playableCount: cards.filter(card => difficulties.some(mode => playable(card, mode))).length,
    total: matches.length, items: matches.slice(offset, offset + query.pageSize).map(eventRow),
  };
}

type Edit = Omit<z.output<typeof eventPatch>, 'revision'>;
const tierNames = { historical: '历史', important: '重要', general: '一般', routine: '日常', reference: '参考', ungraded: '未分级' };
export async function changeEvent(id: string, revision: number, patch: Edit | null, actor: string) {
  return transaction(async trx => {
    const current = await lockRow(trx, 'timeline_catalog', { id: 1 });
    if (Number(current.revision) !== revision) throw new HttpError(409, 'STALE_ROUND');
    const { cards } = await loadRelease(trx, current.version);
    const existing = cards.find(card => card.id === id);
    if (!existing) throw new HttpError(404, 'NOT_FOUND');
    const updated: SourceCard = { ...existing, ...patch };
    if (patch?.importance && patch.importance !== existing.importance) {
      updated.importance_reason = `管理员将此题的重要度从「${tierNames[existing.importance ?? 'ungraded']}」调整为「${tierNames[patch.importance]}」。`;
    }
    if (patch?.enabled === true && existing.enabled === undefined) delete updated.enabled;
    if (patch && Object.keys(patch).every(key => updated[key] === existing[key])) {
      return { version: current.version as string, revision };
    }
    const next = patch ? cards.map(card => card === existing ? updated : card) : cards.filter(card => card !== existing);
    const entry = await inspectPlayerManifest(trx, { format: 1, cards: next });
    await changeCatalogIn(trx, entry.version, revision, actor, entry);
    return { version: entry.version, revision: revision + 1 };
  });
}

export const adminEvents = Router();
adminEvents.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
adminEvents.get('/', validateQuery(eventQuery), asyncHandler(async (req, res) => {
  res.json(await listEvents(eventQuery.parse(req.query)));
}));
adminEvents.patch('/:id', validateParams(eventId), validateBody(eventPatch), asyncHandler(async (req, res) => {
  const { revision, ...patch } = req.body as z.output<typeof eventPatch>;
  res.json(await changeEvent(req.params.id, revision, patch, 'admin:' + req.user!.id));
}));
adminEvents.delete('/:id', validateParams(eventId), validateBody(revisionBody), asyncHandler(async (req, res) => {
  res.json(await changeEvent(req.params.id, req.body.revision, null, 'admin:' + req.user!.id));
}));
