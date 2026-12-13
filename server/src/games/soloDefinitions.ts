export interface SoloGameVariantDefinition {
  readonly key: string;
  readonly engine: string;
  readonly target: string;
  readonly difficultyScoped: boolean;
}

/**
 * Single source of truth for entertainment single-player game variants served
 * through `/api/game`. Shared by `games/registry.ts` and `services/gameModes.ts`
 * without introducing a circular dependency between core services and game modules.
 */
export const ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS = {
  'cs-chain': {
    key: 'cs-chain',
    engine: 'player-chain',
    target: 'topic',
    difficultyScoped: false,
  },
  grid: {
    key: 'grid',
    engine: 'player-grid',
    target: 'cells',
    difficultyScoped: false,
  },
  'timeline-sort': {
    key: 'timeline-sort',
    engine: 'event-order',
    target: 'events',
    difficultyScoped: true,
  },
  location: {
    key: 'location',
    engine: 'location-guess',
    target: 'location',
    difficultyScoped: true,
  },
  'card-link': {
    key: 'card-link',
    engine: 'card-chain',
    target: 'player-chain',
    difficultyScoped: true,
  },
} as const;

export type EntertainmentSoloVariant = keyof typeof ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS;
