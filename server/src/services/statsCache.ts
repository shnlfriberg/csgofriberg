import { DIFFICULTY_LEVELS } from '../difficulties';
import type { SingleGameVariant } from './gameModes';

const variants: SingleGameVariant[] = ['classic', 'turtle-soup'];

const difficultyKeys = DIFFICULTY_LEVELS.map((difficulty) => difficulty.key);

function normalizedSelection(difficulties: readonly string[]): string[] {
  const selected = new Set(difficulties);
  return difficultyKeys.filter((difficulty) => selected.has(difficulty));
}

function selectionKey(difficulties: readonly string[]): string {
  return normalizedSelection(difficulties).join('+');
}

export function globalStatsCacheKey(difficulties: readonly string[], variant: SingleGameVariant = 'classic'): string {
  return `stats:global:v4:${variant}:${selectionKey(difficulties)}`;
}

export function globalStatsGroupedCacheKey(variant: SingleGameVariant = 'classic'): string {
  return `stats:global:v6:${variant}:grouped`;
}

export function globalUsersCountCacheKey(): string {
  return 'stats:global:v1:users';
}

export function personalStatsCacheKey(identityKey: string, difficulties: readonly string[], variant: SingleGameVariant = 'classic'): string {
  return `stats:personal:v3:${identityKey}:${variant}:${selectionKey(difficulties)}`;
}

export function personalStatsGroupedCacheKey(identityKey: string, variant: SingleGameVariant = 'classic'): string {
  return `stats:personal:v4:${identityKey}:${variant}:grouped`;
}

export function allGlobalStatsCacheKeys(): string[] {
  return [...variants.map((variant) => globalStatsGroupedCacheKey(variant)), globalUsersCountCacheKey()];
}

export function allPersonalStatsCacheKeys(identityKey: string): string[] {
  return variants.map((variant) => personalStatsGroupedCacheKey(identityKey, variant));
}

export function globalStatsCacheKeysForDifficulty(_difficulty: string, variant: SingleGameVariant = 'classic'): string[] {
  return [globalStatsGroupedCacheKey(variant)];
}

export function personalStatsCacheKeysForDifficulty(identityKey: string, _difficulty: string, variant: SingleGameVariant = 'classic'): string[] {
  return [personalStatsGroupedCacheKey(identityKey, variant)];
}
