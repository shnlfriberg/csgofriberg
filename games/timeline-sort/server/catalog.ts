import type { Knex } from 'knex';
import { createHash } from 'node:crypto';
import { db } from '../../../server/src/db/knex';
import { bindRelease } from './playerBindings';
import { HttpError } from '../../../server/src/middleware/common';
import { lockRow, transaction } from '../../../server/src/db/transaction';
import { z } from 'zod';
import {
  canDraw, cardDateKind, cardSchema, catalogMaxCards, difficulties, draw, handSizes, legacyPlayable, manifest, playable,
  rules, rulesByHand, ruleVersion, type HandSize, type SourceCard, type Mode,
} from './rules';

function byDifficulty<T>(value: (mode: Mode) => T) {
  return Object.fromEntries(difficulties.map((mode) => [mode, value(mode)])) as Record<Mode, T>;
}

function byHand<T>(value: (hand: HandSize) => T) {
  return Object.fromEntries(handSizes.map((hand) => [hand, value(hand)])) as Record<HandSize, T>;
}

function summarize(cards: SourceCard[]) {
  const enabled = cards.filter((c) => c.enabled !== false);
  const eligible = enabled.filter((c) => playable(c, 'historian'));
  const dates = eligible.map((c) => c.date).sort();
  const importance = { historical: 0, important: 0, general: 0, routine: 0, reference: 0, ungraded: 0 };
  for (const card of cards) {
    const tier = card.importance ?? 'ungraded';
    importance[Object.hasOwn(importance, tier) ? tier : 'ungraded']++;
  }
  const availabilityByHand = byHand((hand) => byDifficulty((mode) => canDraw(enabled, mode, hand)));
  return {
    rule: ruleVersion,
    categories: eligible.reduce<Record<string, number>>((totals, c) => {
      totals[c.category] = (totals[c.category] ?? 0) + 1;
      return totals;
    }, {}),
    first: dates[0],
    last: dates[dates.length - 1],
    total: cards.length,
    importance,
    ...byDifficulty((mode) => eligible.filter((c) => playable(c, mode)).length),
    availability: availabilityByHand[5],
    availabilityByHand,
    legacy: {
      normal: enabled.filter((c) => legacyPlayable(c, 'normal')).length,
      hard: enabled.filter((c) => legacyPlayable(c, 'hard')).length,
    },
    missingImages: cards.filter((c) => !c.image_file).length,
    missingEntities: cards.filter((c) => !c.entities.length).length,
  };
}

export type CatalogSummary = ReturnType<typeof summarize>;

function requireAllModes(summary: CatalogSummary) {
  const unavailableByHand = byHand((hand) => difficulties.filter((mode) => !summary.availabilityByHand[hand][mode]));
  const unavailable = [...new Set(handSizes.flatMap((hand) => unavailableByHand[hand]))];
  if (unavailable.length)
    throw new HttpError(409, 'GAME_VARIANT_UNAVAILABLE', {
      unavailable, unavailableByHand, availability: summary.availability, availabilityByHand: summary.availabilityByHand,
    });
}

export async function inspectPlayerManifest(k: Knex, input: unknown) {
  return describeManifest((await bindRelease(k, parseManifest(input))).map(card => cardSchema.parse(card)), true);
}

export function inspectManifest(input: unknown, { requirePlayable = true } = {}) {
  return describeManifest(parseManifest(input), requirePlayable);
}

function parseManifest(input: unknown) {
  const parsed = manifest.safeParse(input);
  if (!parsed.success)
    throw new HttpError(400, 'VALIDATION_FAILED', {
      issues: parsed.error.issues.slice(0, 20).map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  const cards = parsed.data.cards.sort((a, b) => a.id.localeCompare(b.id, 'en'));
  if (new Set(cards.map((c) => c.id)).size !== cards.length)
    throw new HttpError(400, 'VALIDATION_FAILED', { reason: 'duplicate-id' });
  return cards;
}

function describeManifest(cards: SourceCard[], requirePlayable: boolean) {
  const summary = summarize(cards);
  if (requirePlayable) requireAllModes(summary);
  // A JSON export with reordered object fields represents the same revision. Array order is meaningful.
  const payload = JSON.stringify({ format: 1, cards }, (_key, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
  const version = createHash('sha256').update(payload).digest('hex');
  return { payload, version, summary };
}
// Incremental imports contain complete cards. Omitted IDs retain their current content.
const updates = z.object({ format: z.literal(1), cards: z.array(cardSchema).min(1).max(catalogMaxCards) });
export function mergeManifest(current: SourceCard[], input: unknown) {
  const parsed = updates.safeParse(input);
  if (!parsed.success)
    throw new HttpError(400, 'VALIDATION_FAILED', {
      issues: parsed.error.issues.slice(0, 20).map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  const cards = new Map(current.map((card) => [card.id, card]));
  const seen = new Set<string>();
  for (const card of parsed.data.cards) {
    if (seen.has(card.id)) throw new HttpError(400, 'VALIDATION_FAILED', { reason: 'duplicate-id' });
    seen.add(card.id);
    cards.set(card.id, card);
  }
  return { format: 1, cards: [...cards.values()] };
}

export async function seedCatalog(k: Knex) {
  if (await k('timeline_catalog').where({ id: 1 }).first()) return;
  const { default: seed } = await import('./starter.json');
  const initial = inspectManifest(seed);
  await k.transaction(async (trx) => {
    await trx('timeline_releases')
      .insert({
        version: initial.version,
        payload: initial.payload,
        summary: JSON.stringify(initial.summary),
        actor: 'migration',
        created_at: Date.now(),
      })
      .onConflict('version')
      .ignore();
    await trx('timeline_catalog')
      .insert({ id: 1, version: initial.version, revision: 1 })
      .onConflict('id')
      .ignore();
  });
}
export async function changeCatalog(
  version: string,
  expected: number,
  actor: string,
  entry?: ReturnType<typeof inspectManifest>,
) {
  return transaction((trx) => changeCatalogIn(trx, version, expected, actor, entry));
}
export async function changeCatalogIn(
  trx: Knex.Transaction, version: string, expected: number, actor: string,
  entry?: ReturnType<typeof inspectManifest>,
) {
  const current = await lockRow(trx, 'timeline_catalog', { id: 1 });
  if (Number(current.revision) !== expected) throw new HttpError(409, 'STALE_ROUND');
  if (entry) {
    requireAllModes(entry.summary);
    await trx('timeline_releases')
      .insert({
        version,
        payload: entry.payload,
        summary: JSON.stringify(entry.summary),
        actor,
        created_at: Date.now(),
      })
      .onConflict('version')
      .ignore();
  } else {
    const target = await trx('timeline_releases').where({ version }).first('payload');
    if (!target) throw new HttpError(404, 'NOT_FOUND');
    requireAllModes(summarize(JSON.parse(target.payload).cards));
  }
  if (version !== current.version) {
    await trx('timeline_catalog')
      .where({ id: 1 })
      .update({ version, revision: expected + 1 });
    await trx('timeline_changes').insert({
      version,
      previous: current.version,
      actor,
      created_at: Date.now(),
    });
  }
  return { version };
}
const RELEASE_CACHE_MAX = 4;
const releaseCache = new Map<string, { version: string; cards: SourceCard[]; summary?: CatalogSummary }>();

export async function loadRelease(k: Knex, version: string) {
  const hit = releaseCache.get(version);
  if (hit) {
    releaseCache.delete(version);
    releaseCache.set(version, hit);
    return hit;
  }
  const row = await k('timeline_releases').where({ version }).first('payload');
  if (!row) throw new HttpError(404, 'NOT_FOUND');
  const release: { version: string; cards: SourceCard[]; summary?: CatalogSummary } = {
    version,
    cards: JSON.parse(row.payload).cards,
  };
  if (k === db) {
    releaseCache.delete(version);
    releaseCache.set(version, release);
    while (releaseCache.size > RELEASE_CACHE_MAX) {
      releaseCache.delete(releaseCache.keys().next().value!);
    }
  }
  return release;
}

let cachedPlayable:
  | { version: string; sources: Map<number, { prompt: string; date: string; kind: string; category: string }[]> }
  | undefined;

export async function playableNewsCards(k: Knex) {
  const { version } = await k('timeline_catalog').where({ id: 1 }).first('version');
  const hit = cachedPlayable;
  if (hit && hit.version === version) return hit.sources;
  const { cards } = await loadRelease(k, version);
  const sources = new Map<number, { prompt: string; date: string; kind: string; category: string }[]>();
  for (const card of cards) {
    if (!playable(card, 'historian')) continue;
    const id = Number(card.news_source_id ?? card.news_url?.match(/^https?:\/\/(?:www\.)?hltv\.org\/news\/(\d+)(?:\/|$)/i)?.[1]);
    if (!Number.isSafeInteger(id) || id < 1) continue;
    const items = sources.get(id) ?? [];
    items.push({ prompt: card.text_cn, date: card.date, kind: cardDateKind(card), category: card.category });
    sources.set(id, items);
  }
  if (k === db) cachedPlayable = { version, sources };
  return sources;
}

export async function activeCatalogSummary(k: Knex, version?: string) {
  const activeVersion = version ?? (await k('timeline_catalog').where({ id: 1 }).first('version')).version;
  const release = await loadRelease(k, activeVersion);
  return (release.summary ??= summarize(release.cards));
}

export async function newDeck(k: Knex, mode: Mode, recent?: Set<string>, hand: HandSize = 5) {
  const { version } = await k('timeline_catalog').where({ id: 1 }).first('version');
  const release = await loadRelease(k, version);
  return draw(release.cards, version, mode, recent, undefined, hand);
}
export async function catalogInfo() {
  const current = await db('timeline_catalog').where({ id: 1 }).first();
  const releases = await db('timeline_releases')
    .select('version', 'created_at', 'summary', 'actor')
    .orderBy('created_at', 'desc');
  const activeSummary = await activeCatalogSummary(db, current.version);
  return {
    current,
    activeSummary,
    releases: releases.map((r) => ({
      ...r, summary: r.version === current.version ? activeSummary : JSON.parse(r.summary),
    })),
    ruleVersion,
    rules,
    rulesByHand,
  };
}
