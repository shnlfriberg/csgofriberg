import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, HttpError, validateParams, validateQuery } from '../middleware/common';
import { optionalAuth } from '../middleware/auth';
import { requestOwner } from '../location/identity';
import { chainPlayerList } from '../cs-chain/games';
import { gridPlayerList, playerPhoto } from '../grid/playerList';
import { db } from '../db/knex';
import { getPublicPlayerList, searchCachedPlayers } from '../services/playerCache';
import { rateLimit, requestIdentity } from '../middleware/rateLimit';

const router = Router();
const rosterHash = z.string().regex(/^[a-f0-9]{64}$/);
const listQuery = z.union([
  z.object({ gridRoster: rosterHash }).strict(),
  z.object({ chainGame: z.uuid() }).strict(),
  z.object({}).strict(),
]);
const MAX_MEDIA_CACHE_ENTRIES = 1000;
const photoCache = new Map<string, Buffer>();
let cachedPublicList: { version: string; body: Buffer } | null = null;

function getCachedPhoto(hash: string): Buffer | undefined {
  const hit = photoCache.get(hash);
  if (!hit) return undefined;
  photoCache.delete(hash);
  photoCache.set(hash, hit);
  return hit;
}

function setCachedPhoto(hash: string, bytes: Buffer): void {
  photoCache.delete(hash);
  photoCache.set(hash, bytes);
  if (photoCache.size > MAX_MEDIA_CACHE_ENTRIES) {
    photoCache.delete(photoCache.keys().next().value!);
  }
}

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
    let bytes = getCachedPhoto(hash);
    if (!bytes) {
      const row = await db('grid_media').where({ hash }).first('bytes');
      if (!row) throw new HttpError(404, 'NOT_FOUND');
      bytes = Buffer.from(row.bytes);
      setCachedPhoto(hash, bytes);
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
  (req, res, next) => req.query.chainGame ? optionalAuth(req, res, next) : next(),
  rateLimit({ name: 'player-list', limit: 60, windowSeconds: 60, key: requestIdentity, failClosed: true }),
  validateQuery(listQuery),
  asyncHandler(async (req, res) => {
    const scoped = req.query as z.infer<typeof listQuery>;
    const isPublic = !('gridRoster' in scoped) && !('chainGame' in scoped);
    const list = 'gridRoster' in scoped ? await gridPlayerList(scoped.gridRoster)
      : 'chainGame' in scoped ? await chainPlayerList(db, scoped.chainGame, requestOwner(req).key)
      : await getPublicPlayerList();
    const etag = `\"players-${list.version}\"`;
    res.setHeader('ETag', etag);
    if ('chainGame' in scoped) res.vary('Cookie');
    res.setHeader('Cache-Control', ('chainGame' in scoped ? 'private' : 'public') + ', max-age=0, must-revalidate');
    res.setHeader('X-Player-List-Version', list.version);
    if (req.fresh) return res.status(304).end();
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
