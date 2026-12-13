import { config } from '../../../server/src/config';
import { db } from '../../../server/src/db/knex';
import { userNameFromUsername } from '../../../server/src/middleware/auth';
import type { GameModule } from '../../../server/src/games/registry';
import { GAME_SCHEMAS } from '../../../server/src/games/schemas';
import { ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS } from '../../../server/src/games/soloDefinitions';
import { catalogImportBytes } from '../../../server/src/games/limits';
import { timelineAdmin, timelineMedia, timelineRoutes, timelineStats } from './routes';
import { timelineSolo } from './games';
import { claimTimeline } from './claims';
import { setupTimelineSocket } from './socket';
import { summary as timelineSummary } from './stats';
import { countActiveTimelinePractice, TIMELINE_PRACTICE_PRESENCE_KEY } from './practiceStore';
import { countActiveTimelineFriend, TIMELINE_FRIEND_PRESENCE_KEY } from './roomStore';
import { timelineNewsAdmin } from './news/routes';

export const timelineModule: GameModule = {
  id: 'timeline-sort',
  schema: GAME_SCHEMAS['timeline-sort'],
  routes: {
    prePow: [{ path: '/api/timeline-sort/media', router: timelineMedia }],
    preBodyGate: [
      {
        path: '/api/admin/timeline-sort/import',
        adminImportLimitBytes: catalogImportBytes,
        method: 'post',
      },
      {
        path: '/api/admin/timeline-sort/media',
        adminImportLimitBytes: config.adminImportBodyLimitBytes,
        method: 'use',
      },
    ],
    public: [{ path: '/api/timeline-sort', router: timelineRoutes }],
    admin: [{ path: '/api/admin/timeline-sort', router: timelineAdmin }],
    stats: timelineStats,
  },
  solo: {
    variant: 'timeline-sort',
    definition: ENTERTAINMENT_SOLO_VARIANT_DEFINITIONS['timeline-sort'],
    adapter: timelineSolo,
  },
  runtimeAvailability: async (k) => {
    try {
      const row = await k('timeline_catalog')
        .where({ id: 1 })
        .first('entry_enabled', 'games_enabled');
      if (!row) return { timeline: { entry: true, newGames: true } };
      return {
        timeline: {
          entry: Boolean(row.entry_enabled),
          newGames: Boolean(row.games_enabled),
        },
      };
    } catch {
      return { timeline: { entry: true, newGames: true } };
    }
  },
  playerPerformance: async (_k, identityKey) => {
    const timeline = await timelineSummary(identityKey);
    return timeline.completed || timeline.abandoned ? { timeline } : {};
  },
  claim: ({ guestKey, userId, username }) => claimTimeline(guestKey, userId, userNameFromUsername(username)),
  presence: {
    zsetKeys: () => [TIMELINE_PRACTICE_PRESENCE_KEY(), TIMELINE_FRIEND_PRESENCE_KEY()],
    countModes: async (now) => {
      const [timeline, timelineRedis, timelineRooms, timelineRoomsRedis] = await Promise.all([
        db('timeline_games').where({ status: 'playing', scene: 'practice' }).where('expires_at', '>', now).count({ n: 'id' }).first(),
        countActiveTimelinePractice(now),
        db('timeline_rooms').whereIn('status', ['waiting', 'playing']).count({ n: 'id' }).first(),
        countActiveTimelineFriend(now),
      ]);
      return {
        timelinePractice: Number(timeline?.n ?? 0) + timelineRedis,
        timelineFriend: Number(timelineRooms?.n ?? 0) + timelineRoomsRedis,
      };
    },
  },
  setupSocket: setupTimelineSocket,
};

export const timelineNewsModule: GameModule = {
  id: 'timeline-news',
  schema: GAME_SCHEMAS['timeline-news'],
  routes: {
    preBodyGate: [{ path: '/api/admin/timeline-news', router: timelineNewsAdmin }],
  },
};
