import { z } from 'zod';

export const newsImportance = z.enum(['historical', 'important', 'general', 'routine', 'reference']);
export type Importance = z.infer<typeof newsImportance>;
export type ImportanceCounts = Record<Importance, number>;

// General is the remainder. This also recovers the correct distribution of old two-tier snapshots.
export const countedTiers = ['historical', 'important', 'routine', 'reference'] as const;
export type StoredCounts = Record<(typeof countedTiers)[number], number> & { total: number };

export function importanceCounts(row: StoredCounts): ImportanceCounts {
  const { total, historical, important, routine, reference } = row;
  return { historical, important, general: total - historical - important - routine - reference, routine, reference };
}
