import express, { Router } from 'express';
import { redis, redisKey } from '../../../server/src/redis';
import { userNameFromUsername } from '../../../server/src/middleware/auth';
import { ensureLocationPresenceIndex, locationPresenceKey } from './presence';
import type { GameModule } from '../../../server/src/games/registry';
import { GAME_SCHEMAS } from '../../../server/src/games/schemas';
import { ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS } from '../../../server/src/games/soloDefinitions';
import locationRoutes, { adminLocationRoutes, locationStats } from './routes';
import locationSubmissionRoutes from './submissionRoutes';
import { assetDirectory } from './assets';
import { publicSubmissionAssetGuard } from './submissionAssetGuard';
import { locationSoloAdapter } from './soloGame';
import { claimLocation } from './games';
import { claimSubmissions } from './submissions';
import { setupLocationSocket } from './rooms';
import { startLocationDailyScheduler } from './dailyScheduler';

const locationAssetsRouter = Router();
locationAssetsRouter.use(
  publicSubmissionAssetGuard,
  express.static(assetDirectory, { index: false, fallthrough: false, maxAge: '1y', immutable: true }),
);

export const locationModule: GameModule = {
  id: 'location',
  schema: GAME_SCHEMAS.location,
  routes: {
    preBodyGate: [
      { path: '/api/admin/location', router: adminLocationRoutes },
      // Screenshot bodies must be handled before the generic 64 KiB JSON/body gate.
      { path: '/api/location/submissions', router: locationSubmissionRoutes },
    ],
    public: [
      { path: '/api/location', router: locationRoutes },
      { path: '/location-assets', router: locationAssetsRouter },
    ],
    stats: locationStats,
  },
  solo: {
    variant: 'location',
    definition: ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS.location,
    adapter: locationSoloAdapter,
  },
  adminPendingCount: async (k) => {
    const row = await k('location_submissions').count({ count: '*' }).first();
    return { submissions: Number(row?.count ?? 0) };
  },
  claim: async ({ guestKey, userId, username }) => {
    const displayName = userNameFromUsername(username);
    const claimed = await claimLocation(guestKey, userId, displayName);
    await claimSubmissions(guestKey, userId, displayName);
    return claimed;
  },
  presence: {
    zsetKeys: () => [locationPresenceKey('daily'), locationPresenceKey('random')],
    countModes: async (now) => {
      const client = redis();
      if (!client) throw new Error('REDIS_UNAVAILABLE');
      await ensureLocationPresenceIndex();
      const [locationRooms, locationRandom] = await Promise.all([
        client.zRange(redisKey('location:rooms'), 0, -1),
        client.zCount(locationPresenceKey('random'), now + 1, '+inf'),
      ]);
      let activeRooms = 0;
      for (let offset = 0; offset < locationRooms.length; offset += 100) {
        // These scores are maintenance times, NOT expiry times.
        const keys = locationRooms.slice(offset, offset + 100).map((id) => redisKey(`location:room:${id}`));
        if (keys.length) activeRooms += await client.exists(keys);
      }
      return { locationRooms: activeRooms, locationRandom };
    },
  },
  setupSocket: setupLocationSocket,
  startWorkers: () => [{ name: 'location-daily', stop: startLocationDailyScheduler() }],
};
