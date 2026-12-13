import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, HttpError, validateParams, validateQuery } from '../middleware/common';
import { optionalAuth } from '../middleware/auth';
import { requestOwner } from '../middleware/identity';
import { playerPhoto } from '../../../games/grid/server/playerList';
import { db } from '../db/knex';
import { getPublicPlayerList, searchCachedPlayers } from '../services/playerCache';
import { getGridMedia, setGridMedia } from '../services/gridMediaCache';
import { rateLimit, requestIdentity } from '../middleware/rateLimit';
import { GAME_MODULES } from '../games/registry';

const router = Router();
const rosterHash = z.string().regex(/^[a-f0-9]{64}$/);
const playerListScopes = GAME_MODULES.flatMap((mod) =>
  mod.playerListScope ? [mod.playerListScope] : [],
);
const emptyListQuery = z.object({}).strict();
const scopedListQueries = playerListScopes.map((scope) => z.object({ [scope.param]: scope.schema }).strict());
const listQuery: z.ZodTypeAny = scopedListQueries.length > 0
  ? z.union([emptyListQuery, scopedListQueries[0], ...scopedListQueries.slice(1)])
  : emptyListQuery;
let cachedPublicList: { version: string; body: Buffer } | null = null;

export const playerPhotos = Router();
playerPhotos.get('/:playerId/photo',
  rateLimit({ name: 'player-photo', limit: 300, windowSeconds: 60, failClosed: true }),
  validateParams(z.object({ playerId: z.coerce.number().int().positive().max(2147483647) })),
  validateQuery(z.object({ gridRoster: rosterHash.optional() }).strict()),
  asyncHandler(async (req, res) => {
    const hash = await playerPhoto(Number(req.params.playerId), req.query.gridRoster as string | undefined);
    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
    res.setHeader('ETag', '"' + hash + '"');
    if (req.fresh) return res.status(304).end();
    let bytes = getGridMedia(hash);
    if (!bytes) {
      const row = await db('grid_media').where({ hash }).first('bytes');
      if (!row) throw new HttpError(404, 'NOT_FOUND');
      bytes = Buffer.from(row.bytes);
      setGridMedia(hash, bytes);
    }
    res.type('image/webp').send(bytes);
  }),
);
const playerSearchQuery = z.object({
  search: z.string().trim().max(100).default(''),
  suggest: z.enum(['0', '1']).default('0').transform((value) => value === '1'),
});

router.get(
  '/list',
  (req, res, next) =>
    playerListScopes.some((scope) => scope.private && req.query[scope.param])
      ? optionalAuth(req, res, next)
      : next(),
  rateLimit({ name: 'player-list', limit: 60, windowSeconds: 60, key: requestIdentity, failClosed: true }),
  validateQuery(listQuery),
  asyncHandler(async (req, res) => {
    const query = req.query as Record<string, unknown>;
    const matchedScope = playerListScopes.find((scope) => Object.prototype.hasOwnProperty.call(query, scope.param));
    const isPublic = !matchedScope;
    const isPrivate = Boolean(matchedScope?.private);
    const list = matchedScope
      ? await matchedScope.resolve(db, String(query[matchedScope.param]), isPrivate ? requestOwner(req).key : '')
      : await getPublicPlayerList();
    const etag = `\"players-${list.version}\"`;
    res.setHeader('ETag', etag);
    if (isPrivate) res.vary('Cookie');
    res.setHeader('Cache-Control', (isPrivate ? 'private' : 'public') + ', max-age=0, must-revalidate');
    res.setHeader('X-Player-List-Version', list.version);
    if (req.fresh) return res.status(304).end();
    if ('body' in list && Buffer.isBuffer(list.body)) {
      return res.type('application/json').send(list.body);
    }
    if (isPublic) {
      if (!cachedPublicList || cachedPublicList.version !== list.version) {
        cachedPublicList = { version: list.version, body: Buffer.from(JSON.stringify(list)) };
      }
      return res.type('application/json').send(cachedPublicList.body);
    }
    res.json(list);
  })
);

/**
 * 查选手 / 自动补全。
 * - ?search=xxx 模糊搜索昵称/队伍
 * - ?suggest=1 仅返回 id+nickname(猜测输入补全用,不泄露属性)
 */
router.get(
  '/',
  rateLimit({
    name: 'player-search',
    limit: 10,
    windowSeconds: 60,
    failClosed: true,
  }),
  validateQuery(playerSearchQuery),
  asyncHandler(async (req, res) => {
    const { search, suggest } = req.query as unknown as z.infer<typeof playerSearchQuery>;

    const players = searchCachedPlayers(search, suggest ? 10 : 100);

    if (suggest) {
      return res.json(players.map((p) => ({ id: p.id, nickname: p.nickname })));
    }
    res.json(
      players.map((p) => ({
        id: p.id,
        nickname: p.nickname,
        nationality: p.nationality,
        region: p.region,
        team: p.team,
        age: p.age,
        role: p.role,
        majorChampionships: p.major_championships,
        majorAppearances: p.major_appearances,
        difficulties: p.difficulties ?? [],
        isActive: Boolean(p.is_active),
      }))
    );
  })
);

export default router;
