import { type Variant } from '@friberg/card-link-core';
import { z } from 'zod';
import { db } from '../../../server/src/db/knex';
import { HttpError } from '../../../server/src/middleware/common';
import { cardDirectory } from './directory';
import { loadGraph } from './graphs';
import { cached, invalidateCached } from '../../../server/src/services/queryCache';
import { identityKeys } from './claims';
import { decodeReplay } from './replay';
import { edgeKey, evidenceIndex, seatId } from './views';
import type { Owner } from './types';
import { variantSchema } from './validation';
import { replaySummary, replaySummarySchema } from './replaySummary';

export const CARD_GLOBAL_STATS_CACHE_KEY = 'card:stats:global:v2:grouped';
export const cardPersonalStatsCacheKey = (ownerKey: string) => `card:stats:personal:v1:${ownerKey}`;

export async function invalidateCardPersonalStats(...ownerKeys: string[]): Promise<void> {
  const unique = [...new Set(ownerKeys.filter(Boolean))];
  if (!unique.length) return;
  await invalidateCached(...unique.map(cardPersonalStatsCacheKey));
}

export const statsQuery = z.object({ variant: variantSchema.default('unlimited') }).strict();
export const replaysQuery = statsQuery.extend({
  scene: z.enum(['all', 'practice', 'daily', 'friend', 'ranked']).default('all'),
  page: z.coerce.number().int().min(1).max(500).default(1),
});

interface CardBucket {
  variant: Variant;
  scene: string;
  games: number;
  entries: number;
  solved: number;
  hops: number;
  elapsed: number;
}

interface GroupedCardPersonal {
  buckets: CardBucket[];
  ratings: Record<string, number>;
}

async function loadGroupedBuckets(keys?: string[]): Promise<CardBucket[]> {
  const query = db('card_participants');
  if (keys) query.whereIn('identity_key', keys);
  const rows = await query.groupBy('variant', 'scene').select('variant', 'scene')
    .countDistinct({ games: 'match_id' }).count({ entries: '*' })
    .sum({ solved: 'solved', hops: 'hops', elapsed: 'elapsed' }) as unknown as {
      variant: Variant; scene: string; games: string | number; entries: string | number;
      solved: string | number; hops: string | number; elapsed: string | number;
    }[];
  return rows.map((row) => ({
    variant: row.variant,
    scene: row.scene,
    games: Number(row.games),
    entries: Number(row.entries),
    solved: Number(row.solved),
    hops: Number(row.hops),
    elapsed: Number(row.elapsed),
  }));
}

function summarizeVariant(buckets: CardBucket[], variant: Variant) {
  const filtered = buckets.filter((row) => row.variant === variant);
  const modes = Object.fromEntries(filtered.map((row) => [row.scene, row.games]));
  let games = 0, entries = 0, rounds = 0, solved = 0, hops = 0, elapsed = 0;
  for (const row of filtered) {
    games += row.games;
    entries += row.entries;
    rounds += row.entries * (['friend', 'ranked'].includes(row.scene) ? 3 : 1);
    solved += row.solved;
    hops += row.hops;
    elapsed += row.elapsed;
  }
  return {
    games, entries, rounds, solved, modes,
    solveRate: rounds ? solved / rounds : null,
    averageHops: solved ? hops / solved : null,
    averageElapsed: solved ? elapsed / solved : null,
  };
}

export async function cardStats(owner: Owner, variant: Variant) {
  const [personalGrouped, globalBuckets] = await Promise.all([
    cached(cardPersonalStatsCacheKey(owner.key), 60, async (): Promise<GroupedCardPersonal> => {
      const keys = await identityKeys(owner);
      const [buckets, ratingRows] = await Promise.all([
        loadGroupedBuckets(keys),
        owner.userId ? db('card_ratings').where({ user_id: owner.userId }).select('variant', 'rating') : Promise.resolve([]),
      ]);
      const ratings: Record<string, number> = {};
      for (const row of ratingRows as Array<{ variant: string; rating: string | number }>) {
        ratings[row.variant] = Number(row.rating);
      }
      return { buckets, ratings };
    }),
    cached(CARD_GLOBAL_STATS_CACHE_KEY, 120, () => loadGroupedBuckets(), { localTtlMs: 15_000, staleSeconds: 600 }),
  ]);
  return {
    personal: summarizeVariant(personalGrouped.buckets, variant),
    global: summarizeVariant(globalBuckets, variant),
    rating: personalGrouped.ratings[variant] ?? null,
  };
}
export async function cardReplays(owner: Owner, options: z.infer<typeof replaysQuery>) {
  const query = db('card_participants as p').join('card_results as r', 'r.match_id', 'p.match_id')
    .whereIn('p.identity_key', await identityKeys(owner)).where('p.variant', options.variant);
  if (options.scene !== 'all') query.where('p.scene', options.scene);
  const rows = await query.orderBy('r.created_at', 'desc').orderBy('p.match_id').orderBy('p.identity_key')
    .offset((options.page - 1) * 15).limit(16)
    .select('p.match_id', 'p.identity_key', 'p.variant', 'p.scene', 'p.solved', 'p.hops', 'p.elapsed', 'r.created_at', 'p.replay_summary');
  const visible = rows.slice(0, 15);
  const summaries = visible.map(row => {
    try { return replaySummarySchema.safeParse(JSON.parse(row.replay_summary)); } catch { return null; }
  });
  const legacyIds = visible.filter((_row, index) => !summaries[index]?.success).map(row => row.match_id);
  const legacy = legacyIds.length ? await db('card_results').whereIn('match_id', legacyIds).select('match_id', 'payload') : [];
  const oldPayloads = new Map(legacy.map(row => [String(row.match_id), row.payload]));
  return { hasNext: rows.length > 15, items: visible.map((row, index) => {
    const parsed = summaries[index];
    const summary = parsed?.success ? parsed.data : replaySummary(decodeReplay(oldPayloads.get(String(row.match_id))!), row.identity_key);
    // No identity keys or stored payloads are exposed by the list endpoint.
    return { id: String(row.match_id), variant: row.variant, scene: row.scene,
      ...summary,
      solved: Number(row.solved), hops: Number(row.hops),
      elapsed: Number(row.elapsed), finishedAt: Number(row.created_at) };
  }) };
}

/** One settled match of this identity (or its claimed guest keys) with the evidence of every saved path. */
export async function cardReplayDetail(id: string, owner: Owner) {
  if (!(await db('card_participants').where({ match_id: id }).whereIn('identity_key', await identityKeys(owner)).first()))
    throw new HttpError(404, 'CARD_MATCH_NOT_FOUND');
  const row = await db('card_results').where({ match_id: id }).first();
  const result = decodeReplay(row.payload);
  const g = await loadGraph(result.match.graphVersion);
  const referencedIds = new Set<number>();
  for (const q of result.match.questions as { start: number; end: number }[]) {
    referencedIds.add(q.start);
    referencedIds.add(q.end);
  }
  const indexed = evidenceIndex(g.data);
  const seenEdges = new Set<string>();
  const evidence: typeof g.data.edges = [];
  for (const p of result.players as { results: ({ path: number[] } | null)[] }[]) {
    for (const r of p.results) {
      if (!r?.path) continue;
      for (let i = 0; i < r.path.length; i++) {
        referencedIds.add(r.path[i]);
        if (i > 0) {
          const key = edgeKey(r.path[i - 1], r.path[i]);
          if (!seenEdges.has(key)) {
            seenEdges.add(key);
            const edge = indexed.get(key);
            if (edge) evidence.push(edge);
          }
        }
      }
    }
  }
  return {
    ...result,
    playersDirectory: await cardDirectory(
      g.data.players.filter((p) => referencedIds.has(p.id)),
      result.match.variant,
    ),
    evidence,
  };
}

