import type { PresenceModes } from '@friberg/shared-core';
import { config } from '../../../server/src/config';
import { db } from '../../../server/src/db/knex';
import type { GameModule } from '../../../server/src/games/registry';
import { GAME_SCHEMAS } from '../../../server/src/games/schemas';
import { ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS } from '../../../server/src/games/soloDefinitions';
import cardRoutes, { adminCardRoutes, cardStatsRouter } from './routes';
import { cachedCardConfig } from './operations';
import { cardSoloAdapter } from './soloGame';
import { claimCardResults } from './claims';
import { setupCardSocket } from './socket';

export const cardLinkModule: GameModule = {
  id: 'card-link',
  schema: GAME_SCHEMAS['card-link'],
  routes: {
    preBodyGate: [
      {
        path: '/api/admin/card-link/careers',
        adminImportLimitBytes: config.adminImportBodyLimitBytes,
        method: 'use',
      },
    ],
    public: [{ path: '/api/card-link', router: cardRoutes }],
    admin: [{ path: '/api/admin/card-link', router: adminCardRoutes }],
    stats: cardStatsRouter,
  },
  solo: {
    variant: 'card-link',
    definition: ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS['card-link'],
    adapter: cardSoloAdapter,
  },
  runtimeAvailability: async () => {
    try {
      const card = await cachedCardConfig();
      return {
        cardLink: {
          enabled: Boolean(card.enabled),
          scenes: {
            practice: Boolean(card.scenes.practice),
            daily: Boolean(card.scenes.daily),
            friend: Boolean(card.scenes.friend),
            ranked: Boolean(card.scenes.ranked),
          },
        },
      };
    } catch {
      return {
        cardLink: {
          enabled: false,
          scenes: { practice: true, daily: true, friend: true, ranked: true },
        },
      };
    }
  },
  adminPendingCount: async (k) => {
    const row = await k('card_career_reviews')
      .whereIn('status', ['pending', 'conflict'])
      .count({ count: '*' })
      .first();
    return { careers: Number(row?.count ?? 0) };
  },
  claim: ({ guestKey, userId }) => claimCardResults(guestKey, userId),
  presence: {
    countModes: async () => {
      const cards = await db('card_matches')
        .whereNot('scene', 'daily')
        .whereIn('status', ['waiting', 'preparing', 'playing', 'roundOver'])
        .select('scene')
        .count<Array<{ scene: string; count: number | string }>>({ count: '*' })
        .groupBy('scene');
      const scenes = { practice: 'cardSingle', friend: 'cardFriend', ranked: 'cardRanked' } as const;
      const counts: Partial<PresenceModes> = { cardSingle: 0, cardFriend: 0, cardRanked: 0 };
      for (const row of cards) {
        const key = scenes[row.scene as keyof typeof scenes];
        if (key) counts[key] = Number(row.count);
      }
      return counts;
    },
  },
  setupSocket: setupCardSocket,
};
