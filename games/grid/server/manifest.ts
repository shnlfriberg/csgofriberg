import { z } from 'zod';
import { db } from '../../../server/src/db/knex';
import { startDailyScheduler } from '../../../server/src/services/dailyScheduler';
import { startLeasedWorker } from '../../../server/src/rooms/kernel/lease';
import type { GameModule } from '../../../server/src/games/registry';
import { GAME_SCHEMAS } from '../../../server/src/games/schemas';
import { ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS } from '../../../server/src/games/soloDefinitions';
import { catalogImportBytes } from '../../../server/src/games/limits';
import { gridAdmin, gridMedia, gridRoutes, gridStats } from './routes';
import { expireGridPractice, gridRosterCacheStats, gridSolo, prepareDaily as prepareGridDaily } from './games';
import { claimGrid } from './claim';
import { gridPlayerList } from './playerList';
import { career as gridCareer } from './stats';
import { countActiveGridPractice, GRID_PRACTICE_PRESENCE_KEY } from './practiceStore';

const gridRosterHashSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const gridModule: GameModule = {
  id: 'grid',
  cacheMetrics: () => ({ roster: gridRosterCacheStats() }),
  schema: GAME_SCHEMAS.grid,
  routes: {
    prePow: [{ path: '/api/grid/media', router: gridMedia }],
    preBodyGate: [
      {
        path: ['/api/admin/grid/import', '/api/admin/grid/database/import', '/api/admin/grid/media'],
        adminImportLimitBytes: catalogImportBytes,
        method: 'post',
      },
    ],
    public: [{ path: '/api/grid', router: gridRoutes }],
    admin: [{ path: '/api/admin/grid', router: gridAdmin }],
    stats: gridStats,
  },
  solo: {
    variant: 'grid',
    definition: ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS.grid,
    adapter: gridSolo,
  },
  playerPerformance: async (_k, identityKey) => {
    const grid = await gridCareer(identityKey);
    return grid.personal.played ? { grid: grid.personal } : {};
  },
  playerListScope: {
    param: 'gridRoster',
    schema: gridRosterHashSchema,
    private: false,
    resolve: (_k, hash) => gridPlayerList(hash),
  },
  claim: ({ guestKey, userId }) => claimGrid(guestKey, userId),
  presence: {
    zsetKeys: () => [GRID_PRACTICE_PRESENCE_KEY()],
    countModes: async (now) => {
      const [grids, gridsRedis] = await Promise.all([
        db('grid_games')
          .where({ finished: false, mode: 'practice' })
          .whereNotNull('slot')
          .where('expires_at', '>', now)
          .count({ n: 'id' })
          .first(),
        countActiveGridPractice(now),
      ]);
      return { gridPractice: Number(grids?.n ?? 0) + gridsRedis };
    },
  },
  startWorkers: () => [
    { name: 'grid-daily', stop: startDailyScheduler('grid', prepareGridDaily) },
    { name: 'grid-expiry', stop: startLeasedWorker('grid-expiry', 30_000, () => expireGridPractice(db)) },
  ],
};
