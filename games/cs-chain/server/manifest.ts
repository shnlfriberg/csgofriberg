import { z } from 'zod';
import { db } from '../../../server/src/db/knex';
import type { GameModule } from '../../../server/src/games/registry';
import { GAME_SCHEMAS } from '../../../server/src/games/schemas';
import { ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS } from '../../../server/src/games/soloDefinitions';
import { chainAdmin, chainStats } from './routes';
import { chainPlayerList, chainSolo, claimChain } from './games';
import { setupChainSocket } from './socket';
import { career as chainCareer } from './stats';
import {
  CHAIN_ROOMS_PRESENCE_KEY,
  CHAIN_SOLO_PRESENCE_KEY,
  countActiveChainRooms,
  countActiveChainSolo,
} from './activeStore';

export const chainModule: GameModule = {
  id: 'cs-chain',
  schema: GAME_SCHEMAS['cs-chain'],
  routes: {
    admin: [{ path: '/api/admin/cs-chain', router: chainAdmin }],
    stats: chainStats,
  },
  solo: {
    variant: 'cs-chain',
    definition: ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS['cs-chain'],
    adapter: chainSolo,
  },
  playerPerformance: async (_k, identityKey) => {
    const chain = await chainCareer(identityKey);
    return Object.values(chain).some((scene) => scene.played) ? { chain } : {};
  },
  playerListScope: {
    param: 'chainGame',
    schema: z.uuid(),
    private: true,
    resolve: (k, gameId, ownerKey) => chainPlayerList(k, gameId, ownerKey),
  },
  claim: ({ guestKey, userId }) => claimChain(guestKey, userId),
  presence: {
    zsetKeys: () => [CHAIN_SOLO_PRESENCE_KEY(), CHAIN_ROOMS_PRESENCE_KEY()],
    countModes: async (now) => {
      const [chainSoloCount, chainSoloRedis, chainRooms, chainRoomsRedis] = await Promise.all([
        db('chain_games').where({ scene: 'solo', finished: false }).where('deadline', '>', now).count({ n: 'id' }).first(),
        countActiveChainSolo(now),
        db('chain_rooms').whereIn('status', ['waiting', 'confirm', 'playing']).count({ n: 'id' }).first(),
        countActiveChainRooms(now),
      ]);
      return {
        chainSolo: Number(chainSoloCount?.n ?? 0) + chainSoloRedis,
        chainRooms: Number(chainRooms?.n ?? 0) + chainRoomsRedis,
      };
    },
  },
  setupSocket: setupChainSocket,
};
