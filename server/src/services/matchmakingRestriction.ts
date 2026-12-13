import type { Knex } from 'knex';
import { db } from '../db/knex';
import { HttpError } from '../middleware/common';
import { redisKey, redisState } from '../redis';

const CACHE_TTL_SECONDS = 300;

function restrictionKey(userId: number): string {
  return redisKey(`matchmaking-restriction:${userId}`);
}

export async function isMatchmakingRestricted(userId: number): Promise<boolean> {
  const client = redisState();
  if (client) {
    const cached = await client.get(restrictionKey(userId));
    if (cached === '1' || cached === '0') return cached === '1';
  }

  const user = await db('users').where({ id: userId }).first('matchmaking_restricted');
  const restricted = Boolean(user?.matchmaking_restricted);
  if (client && user) {
    await client.set(restrictionKey(userId), restricted ? '1' : '0', { EX: CACHE_TTL_SECONDS });
  }
  return restricted;
}

export async function cacheMatchmakingRestriction(
  userId: number,
  restricted: boolean
): Promise<void> {
  const client = redisState();
  if (!client) return;
  await client.set(restrictionKey(userId), restricted ? '1' : '0', { EX: CACHE_TTL_SECONDS });
}

export async function assertRankedEligible(
  owner: { userId?: number | null },
  reader: Knex | Knex.Transaction = db,
): Promise<void> {
  if (!owner.userId) throw new HttpError(403, 'EMAIL_VERIFICATION_REQUIRED');
  const user = await reader('users').where({ id: owner.userId }).first();
  if (!user || user.banned_at) throw new HttpError(403, 'USER_BANNED');
  if (!user.email || !user.email_verified_at) {
    throw new HttpError(403, 'EMAIL_VERIFICATION_REQUIRED');
  }
  if (user.matchmaking_restricted) {
    throw new HttpError(403, 'MATCHMAKING_RESTRICTED');
  }
}
