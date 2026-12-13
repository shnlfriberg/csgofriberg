import { redisKey } from '../../redis';
import { DIFFICULTY_LEVELS } from '../../difficulties';
import {
  MATCHMAKING_ENTRY_TTL_MS,
  evalCachedStateScript,
  stateRedis,
  type DbType,
  type MatchmakingPool,
  type QueuedIdentity,
} from './types';

function matchmakingQueueName(dbType: DbType, pool: MatchmakingPool = 'verified'): string {
  return `${pool}:${dbType}`;
}

function matchmakingQueueKey(dbType: DbType, pool: MatchmakingPool = 'verified'): string {
  return redisKey(`matchmaking:${matchmakingQueueName(dbType, pool)}`);
}

export async function queueOrTakeOpponent(
  dbType: DbType,
  identity: QueuedIdentity
): Promise<QueuedIdentity | null> {
  const client = stateRedis();
  if (!client) return null;
  const pool = identity.matchmakingPool ?? 'verified';
  const queueName = matchmakingQueueName(dbType, pool);
  const queueKey = matchmakingQueueKey(dbType, pool);
  const profilePrefix = redisKey('match-profile:');
  if (pool === 'restricted') {
    await evalCachedStateScript(
      'matchmaking-queue-restricted-v1',
      `redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[6])
       redis.call('ZADD', KEYS[1], ARGV[4], ARGV[1])
       redis.call('SET', ARGV[2] .. ARGV[1], ARGV[5], 'EX', 300)
       redis.call('SET', ARGV[3] .. ARGV[1], ARGV[7], 'EX', 300)
       return 1`,
      {
        keys: [queueKey],
        arguments: [
          identity.key,
          profilePrefix,
          redisKey('match-queue:'),
          String(Date.now()),
          JSON.stringify(identity),
          String(Date.now() - MATCHMAKING_ENTRY_TTL_MS),
          queueName,
        ],
      }
    );
    return null;
  }
  const result = await evalCachedStateScript(
    'matchmaking-take-or-queue-v1',
    `redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[8])
     local candidates = redis.call('ZRANGE', KEYS[1], 0, 20)
     for _, candidate in ipairs(candidates) do
       if candidate ~= ARGV[1] and redis.call('ZREM', KEYS[1], candidate) == 1 then
         local profile = redis.call('GET', ARGV[2] .. candidate)
         if profile then
           local decodedOk, decoded = pcall(cjson.decode, profile)
           if decodedOk and decoded.socketId and redis.call('EXISTS', ARGV[3] .. decoded.socketId) == 1 then
             redis.call('DEL', ARGV[2] .. candidate)
             redis.call('DEL', ARGV[6] .. candidate)
             return profile
           end
         end
         redis.call('DEL', ARGV[2] .. candidate)
         redis.call('DEL', ARGV[6] .. candidate)
       end
     end
     redis.call('ZADD', KEYS[1], ARGV[4], ARGV[1])
     redis.call('SET', ARGV[2] .. ARGV[1], ARGV[5], 'EX', 300)
     redis.call('SET', ARGV[6] .. ARGV[1], ARGV[7], 'EX', 300)
     return false`,
    {
      keys: [queueKey],
      arguments: [
        identity.key,
        profilePrefix,
        redisKey('connections:socket:'),
        String(Date.now()),
        JSON.stringify(identity),
        redisKey('match-queue:'),
        queueName,
        String(Date.now() - MATCHMAKING_ENTRY_TTL_MS),
      ],
    }
  );
  return typeof result === 'string' ? JSON.parse(result) as QueuedIdentity : null;
}

export async function requeueCandidate(dbType: DbType, identity: QueuedIdentity): Promise<void> {
  const client = stateRedis();
  if (!client) return;
  const pool = identity.matchmakingPool ?? 'verified';
  const queueName = matchmakingQueueName(dbType, pool);
  await evalCachedStateScript(
    'matchmaking-requeue-v1',
    `redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[5])
     if redis.call('EXISTS', KEYS[3]) == 0 then return 0 end
     redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1])
     redis.call('SET', KEYS[2], ARGV[3], 'EX', 300)
     redis.call('SET', KEYS[4], ARGV[4], 'EX', 300)
     return 1`,
    {
      keys: [
        matchmakingQueueKey(dbType, pool),
        redisKey(`match-profile:${identity.key}`),
        redisKey(`connections:socket:${identity.socketId}`),
        redisKey(`match-queue:${identity.key}`),
      ],
      arguments: [
        identity.key,
        String(Date.now()),
        JSON.stringify(identity),
        queueName,
        String(Date.now() - MATCHMAKING_ENTRY_TTL_MS),
      ],
    }
  );
}

export async function moveQueuedIdentityToPool(
  identity: string,
  pool: MatchmakingPool
): Promise<void> {
  const client = stateRedis();
  if (!client) return;
  const queueIndex = redisKey(`match-queue:${identity}`);
  const oldQueueName = await client.get(queueIndex);
  if (!oldQueueName) return;
  const prefix = oldQueueName.match(/^(restricted|verified):/);
  const dbType = prefix ? oldQueueName.slice(prefix[0].length) : oldQueueName;
  if (!dbType) return;
  const newQueueName = matchmakingQueueName(dbType, pool);
  if (newQueueName === oldQueueName) return;

  await evalCachedStateScript(
    'matchmaking-move-pool-v1',
    `if redis.call('GET', KEYS[4]) ~= ARGV[2] then return 0 end
     local profile = redis.call('GET', KEYS[3])
     if not profile then
       redis.call('ZREM', KEYS[1], ARGV[1])
       redis.call('DEL', KEYS[4])
       return 0
     end
     local decodedOk, decoded = pcall(cjson.decode, profile)
     if not decodedOk then
       redis.call('ZREM', KEYS[1], ARGV[1])
       redis.call('DEL', KEYS[3], KEYS[4])
       return 0
     end
     local score = redis.call('ZSCORE', KEYS[1], ARGV[1]) or ARGV[5]
     redis.call('ZREM', KEYS[1], ARGV[1])
     local targetPool = ARGV[4]
     decoded.matchmakingPool = targetPool
     local destination = KEYS[2]
     local finalQueue = ARGV[3]
     redis.call('ZREMRANGEBYSCORE', destination, '-inf', ARGV[6])
     redis.call('ZADD', destination, score, ARGV[1])
     redis.call('SET', KEYS[3], cjson.encode(decoded), 'EX', 300)
     redis.call('SET', KEYS[4], finalQueue, 'EX', 300)
     return 1`,
    {
      keys: [
        redisKey(`matchmaking:${oldQueueName}`),
        redisKey(`matchmaking:${newQueueName}`),
        redisKey(`match-profile:${identity}`),
        queueIndex,
      ],
      arguments: [
        identity,
        oldQueueName,
        newQueueName,
        pool,
        String(Date.now()),
        String(Date.now() - MATCHMAKING_ENTRY_TTL_MS),
        dbType,
      ],
    }
  );
}

export async function isSocketAlive(socketId: string): Promise<boolean> {
  const client = stateRedis();
  if (!client) return true;
  return (await client.exists(redisKey(`connections:socket:${socketId}`))) === 1;
}

export async function cancelQueue(identity: string, socketId?: string): Promise<void> {
  const client = stateRedis();
  if (!client) return;
  const queueIndex = redisKey(`match-queue:${identity}`);
  const profileKey = redisKey(`match-profile:${identity}`);
  const queueName = await client.get(queueIndex);
  const queueKey = queueName ? redisKey(`matchmaking:${queueName}`) : null;
  if (!queueKey) {
    if (socketId) {
      const rawProfile = await client.get(profileKey);
      if (rawProfile) {
        try {
          const profile = JSON.parse(rawProfile) as { socketId?: unknown };
          if (profile.socketId !== socketId) return;
        } catch {
          return;
        }
      }
    }
    await Promise.all([
      ...DIFFICULTY_LEVELS.map((difficulty) => Promise.all([
        client.zRem(matchmakingQueueKey(difficulty.key, 'restricted'), identity),
        client.zRem(matchmakingQueueKey(difficulty.key, 'verified'), identity),
      ])),
      client.del(profileKey),
      client.del(queueIndex),
    ]);
    return;
  }
  if (socketId) {
    await evalCachedStateScript(
      'matchmaking-cancel-socket-v1',
      `local profile = redis.call('GET', KEYS[2])
       if not profile then return 0 end
       local decodedOk, decoded = pcall(cjson.decode, profile)
       if not decodedOk or decoded.socketId ~= ARGV[2] then return 0 end
       redis.call('ZREM', KEYS[1], ARGV[1])
       redis.call('DEL', KEYS[2], KEYS[3])
       return 1`,
      {
        keys: [
          queueKey,
          profileKey,
          queueIndex,
        ],
        arguments: [identity, socketId],
      }
    );
    return;
  }
  await Promise.all([
    queueKey ? client.zRem(queueKey, identity) : Promise.resolve(0),
    client.del(profileKey),
    client.del(queueIndex),
  ]);
}
