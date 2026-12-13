import { redisKey } from '../../redis';
import { GuessFeedback } from '../../types';
import { isForeignOccupancyValue } from '../../rooms/kernel/occupancy';
import {
  FINISHED_ROOM_TTL_MS,
  MAX_ROOM_GUESS_INTERVAL_MS,
  MAX_ROOM_MAX_GUESSES,
  MAX_ROOM_ROUND_DURATION_MS,
  MIN_ROOM_GUESS_INTERVAL_MS,
  MIN_ROOM_MAX_GUESSES,
  MIN_ROOM_ROUND_DURATION_MS,
  ROOM_TTL_SECONDS,
  cacheRoomTarget,
  evalCachedStateScript,
  identityKey,
  localIdentityRooms,
  localRooms,
  normalizeRoom,
  roomEventsKey,
  roomGuessesKey,
  roomKey,
  roomMetaKey,
  roomPlayersKey,
  roomSpectatorsKey,
  roomTargetCache,
  stateRedis,
  type BoType,
  type RoomGuessTarget,
  type RoomStateProbe,
  type RoomStatus,
  type StoredMatchResult,
  type StoredPlayer,
  type StoredRelayGuess,
  type StoredRoom,
  type StoredRoundResult,
  type StoredSpectator,
} from './types';

export async function getRoom(id: string): Promise<StoredRoom | null> {
  const client = stateRedis();
  if (!client) {
    const room = localRooms.get(id);
    return room ? structuredClone(normalizeRoom(room)) : null;
  }
  const result = await client.multi()
    .get(roomKey(id))
    .hGetAll(roomMetaKey(id))
    .hGetAll(roomPlayersKey(id))
    .hGetAll(roomGuessesKey(id))
    .hGetAll(roomEventsKey(id))
    .hGetAll(roomSpectatorsKey(id))
    .exec();
  const raw = result?.[0] as unknown as string | null;
  if (!raw) return null;
  const room = normalizeRoom(JSON.parse(raw) as StoredRoom);
  const meta = (result?.[1] ?? {}) as unknown as Record<string, string>;
  const players = (result?.[2] ?? {}) as unknown as Record<string, string>;
  const guesses = (result?.[3] ?? {}) as unknown as Record<string, string>;
  const events = (result?.[4] ?? {}) as unknown as Record<string, string>;
  const spectators = (result?.[5] ?? {}) as unknown as Record<string, string>;
  if (!Object.keys(meta).length || !Object.keys(players).length) return room;

  const parseNullableNumber = (value: string | undefined): number | null => {
    if (!value) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const parseNullableJson = <T>(value: string | undefined): T | null => {
    if (!value || value === 'null') return null;
    try {
      return JSON.parse(value) as T;
    } catch {
      return null;
    }
  };
  const playerValues = new Map<string, StoredPlayer>();
  for (const [key, value] of Object.entries(players)) {
    try {
      const player = JSON.parse(value) as StoredPlayer;
      const storedGuesses = guesses[key];
      player.guesses = storedGuesses ? JSON.parse(storedGuesses) as GuessFeedback[] : [];
      if (!Array.isArray(player.guesses)) player.guesses = [];
      playerValues.set(key, player);
    } catch {
      // Keep the snapshot value when one hot field is malformed.
    }
  }
  const orderedPlayers = room.players
    .map((player) => playerValues.get(player.key) ?? player)
    .filter((player, index, all) => all.findIndex((candidate) => candidate.key === player.key) === index);
  for (const player of playerValues.values()) {
    if (!orderedPlayers.some((candidate) => candidate.key === player.key)) orderedPlayers.push(player);
  }
  room.players = orderedPlayers;

  const spectatorValues = new Map<string, StoredSpectator>();
  for (const [key, value] of Object.entries(spectators)) {
    try {
      spectatorValues.set(key, JSON.parse(value) as StoredSpectator);
    } catch {
      // Keep the snapshot value when one hot field is malformed.
    }
  }
  const orderedSpectators = room.spectators
    .map((spectator) => spectatorValues.get(spectator.key) ?? spectator)
    .filter((spectator, index, all) => all.findIndex(
      (candidate) => candidate.key === spectator.key
    ) === index);
  for (const spectator of spectatorValues.values()) {
    if (!orderedSpectators.some((candidate) => candidate.key === spectator.key)) {
      orderedSpectators.push(spectator);
    }
  }
  room.spectators = orderedSpectators;

  room.eventResults = Object.fromEntries(
    Object.entries(events)
      .map(([key, value]) => [key, Number(value)] as const)
      .filter((entry) => Number.isInteger(entry[1]))
  );
  room.status = (meta.status || room.status) as RoomStatus;
  room.targetPlayerId = parseNullableNumber(meta.targetPlayerId);
  room.round = Number(meta.round || room.round);
  room.revision = Number(meta.revision || room.revision);
  room.updatedAt = Number(meta.updatedAt || room.updatedAt);
  if (meta.maxGuesses) room.maxGuesses = Number(meta.maxGuesses);
  if (meta.guessIntervalMs) room.guessIntervalMs = Number(meta.guessIntervalMs);
  if (meta.roundDurationMs) room.roundDurationMs = Number(meta.roundDurationMs);
  room.roundEndsAt = parseNullableNumber(meta.roundEndsAt);
  room.nextRoundAt = parseNullableNumber(meta.nextRoundAt);
  room.roundResult = parseNullableJson<StoredRoundResult>(meta.roundResult);
  room.matchResult = parseNullableJson<StoredMatchResult>(meta.matchResult);
  if (meta.gameMode === 'relay') room.gameMode = 'relay';
  if (meta.totalRounds) room.totalRounds = Number(meta.totalRounds) as BoType;
  if (meta.currentTurnKey !== undefined) room.currentTurnKey = meta.currentTurnKey || null;
  if (meta.relaySolvedRounds) room.relaySolvedRounds = Number(meta.relaySolvedRounds);
  if (meta.relayGuesses) {
    try { room.relayGuesses = JSON.parse(meta.relayGuesses) as StoredRelayGuess[]; } catch { room.relayGuesses = []; }
  }
  for (const key of ['teamScores', 'teamTurnKeys', 'teamGuesses', 'teamLastGuessAt', 'teamExhausted'] as const) {
    if (meta[key]) {
      try { (room as any)[key] = JSON.parse(meta[key]); } catch { /* keep snapshot */ }
    }
  }
  return normalizeRoom(room);
}

export async function getRoomIdForIdentity(identity: string): Promise<string | null> {
  const client = stateRedis();
  const value = client
    ? await client.get(identityKey(identity))
    : localIdentityRooms.get(identity) ?? null;
  // Seats in other room games (图寻, 卡牌连接) share this key but are not classic rooms.
  return isForeignOccupancyValue(value) ? null : value;
}

export async function clearIdentityRoom(identity: string, expectedRoomId?: string): Promise<void> {
  const localValue = localIdentityRooms.get(identity);
  if ((!expectedRoomId && !isForeignOccupancyValue(localValue)) || localValue === expectedRoomId) {
    localIdentityRooms.delete(identity);
  }
  const client = stateRedis();
  if (!client) return;
  if (!expectedRoomId) {
    await evalCachedStateScript(
      'room-identity-clear-classic-v1',
      `local value = redis.call('GET', KEYS[1])
       if value and not string.find(value, '|', 1, true) then return redis.call('DEL', KEYS[1]) end
       return 0`,
      { keys: [identityKey(identity)], arguments: [] }
    );
    return;
  }
  await evalCachedStateScript(
    'room-identity-clear-v1',
    `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
     return 0`,
    { keys: [identityKey(identity)], arguments: [expectedRoomId] }
  );
}

export async function getRoomForIdentity(
  identity: string,
  includeFinished = false
): Promise<StoredRoom | null> {
  const id = await getRoomIdForIdentity(identity);
  if (!id) return null;
  const room = await getRoom(id);
  if (!room) {
    await clearIdentityRoom(identity, id);
    return null;
  }
  if (![...room.players, ...room.spectators].some((member) => member.key === identity)) {
    await clearIdentityRoom(identity, id);
    return null;
  }
  if (room.status === 'finished' && !includeFinished) return null;
  return room;
}

export async function getRoomStateProbeForIdentity(
  identity: string
): Promise<RoomStateProbe | null> {
  const probeFromRoom = (room: StoredRoom | null, roomId: string): RoomStateProbe | null => {
    if (!room || room.id !== roomId) return null;
    if (![...room.players, ...room.spectators].some((member) => member.key === identity)) return null;
    return {
      roomId: room.id,
      roundId: room.round,
      stateVersion: room.revision,
      status: room.status === 'starting' ? 'waiting' : room.status,
      gameMode: room.gameMode,
      currentTurnKey: room.currentTurnKey ?? null,
    };
  };
  const client = stateRedis();
  if (!client) {
    const mapped = localIdentityRooms.get(identity);
    const roomId = isForeignOccupancyValue(mapped) ? undefined : mapped;
    const room = roomId ? localRooms.get(roomId) : undefined;
    return probeFromRoom(room ? normalizeRoom(structuredClone(room)) : null, roomId ?? '');
  }

  const roomId = await client.get(identityKey(identity));
  if (!roomId || isForeignOccupancyValue(roomId)) return null;
  const result = await client.multi()
    .get(identityKey(identity))
    .hmGet(roomMetaKey(roomId), [
      'status',
      'round',
      'revision',
      'gameMode',
      'currentTurnKey',
    ])
    .hExists(roomPlayersKey(roomId), identity)
    .hExists(roomSpectatorsKey(roomId), identity)
    .exec();
  const mappedRoomId = result?.[0] as unknown as string | null;
  const meta = (result?.[1] ?? []) as unknown as Array<string | null>;
  const isPlayer = Number(result?.[2]) === 1;
  const isSpectator = Number(result?.[3]) === 1;
  if (mappedRoomId !== roomId) return null;

  const [statusRaw, roundRaw, revisionRaw, gameModeRaw, currentTurnKeyRaw] = meta;
  const hotMember = isPlayer || isSpectator;
  const roundId = Number(roundRaw);
  const stateVersion = Number(revisionRaw);
  if (
    hotMember
    && ['waiting', 'starting', 'playing', 'round_over', 'finished'].includes(statusRaw ?? '')
    && Number.isInteger(roundId)
    && roundId >= 0
    && Number.isInteger(stateVersion)
    && stateVersion >= 0
  ) {
    const status = statusRaw as RoomStatus;
    return {
      roomId,
      roundId,
      stateVersion,
      status: status === 'starting' ? 'waiting' : status,
      gameMode: gameModeRaw === 'relay2v2' ? 'relay2v2' : gameModeRaw === 'relay' ? 'relay' : 'classic',
      currentTurnKey: currentTurnKeyRaw || null,
    };
  }
  // Legacy rooms may have the snapshot key but no hot metadata yet.
  return probeFromRoom(await getRoom(roomId), roomId);
}

export async function getRoomGuessTarget(
  roomId: string,
  expectedRound: number
): Promise<RoomGuessTarget | null> {
  const cached = roomTargetCache.get(roomId);
  if (cached?.round === expectedRound) return cached;
  const client = stateRedis();
  if (!client) {
    const room = localRooms.get(roomId);
    return room?.targetPlayerId
      ? {
          targetPlayerId: room.targetPlayerId,
          round: room.round,
          maxGuesses: room.maxGuesses,
          guessIntervalMs: room.guessIntervalMs,
          roundDurationMs: room.roundDurationMs,
          gameMode: room.gameMode,
          currentTurnKey: room.currentTurnKey,
        }
      : null;
  }
  const [
    targetRaw,
    roundRaw,
    maxGuessesRaw,
    guessIntervalMsRaw,
    roundDurationMsRaw,
    gameModeRaw,
    currentTurnKeyRaw,
  ] = await client.hmGet(roomMetaKey(roomId), [
    'targetPlayerId',
    'round',
    'maxGuesses',
    'guessIntervalMs',
    'roundDurationMs',
    'gameMode',
    'currentTurnKey',
  ]);
  const targetPlayerId = Number(targetRaw);
  const round = Number(roundRaw);
  const maxGuesses = Number(maxGuessesRaw);
  const guessIntervalMs = Number(guessIntervalMsRaw);
  const roundDurationMs = Number(roundDurationMsRaw);
  if (
    Number.isInteger(targetPlayerId)
    && targetPlayerId > 0
    && round === expectedRound
    && Number.isInteger(maxGuesses)
    && maxGuesses >= MIN_ROOM_MAX_GUESSES
    && maxGuesses <= MAX_ROOM_MAX_GUESSES
    && Number.isInteger(guessIntervalMs)
    && guessIntervalMs >= MIN_ROOM_GUESS_INTERVAL_MS
    && guessIntervalMs <= MAX_ROOM_GUESS_INTERVAL_MS
    && Number.isInteger(roundDurationMs)
    && roundDurationMs >= MIN_ROOM_ROUND_DURATION_MS
    && roundDurationMs <= MAX_ROOM_ROUND_DURATION_MS
  ) {
    const target = {
      round,
      targetPlayerId,
      maxGuesses,
      guessIntervalMs,
      roundDurationMs,
      gameMode: gameModeRaw === 'relay2v2' ? 'relay2v2' as const : gameModeRaw === 'relay' ? 'relay' as const : 'classic' as const,
      currentTurnKey: currentTurnKeyRaw || null,
    };
    cacheRoomTarget(roomId, target);
    return target;
  }

  // Lazy upgrade for rooms created before the hot metadata hash existed.
  const room = await getRoom(roomId);
  if (!room?.targetPlayerId) return null;
  await client.hSet(roomMetaKey(roomId), {
    targetPlayerId: String(room.targetPlayerId),
    status: room.status,
    round: String(room.round),
    maxGuesses: String(room.maxGuesses),
    guessIntervalMs: String(room.guessIntervalMs),
    roundDurationMs: String(room.roundDurationMs),
    revision: String(room.revision),
    updatedAt: String(room.updatedAt),
  });
  await client.expire(roomMetaKey(roomId), ROOM_TTL_SECONDS);
  const target = {
    round: room.round,
    targetPlayerId: room.targetPlayerId,
    maxGuesses: room.maxGuesses,
    guessIntervalMs: room.guessIntervalMs,
    roundDurationMs: room.roundDurationMs,
    gameMode: room.gameMode,
    currentTurnKey: room.currentTurnKey,
  };
  cacheRoomTarget(roomId, target);
  return target;
}

export async function saveRoom(room: StoredRoom): Promise<void> {
  if (room.status === 'finished' && !room.matchResult) {
    throw new Error('INVALID_FINISHED_ROOM');
  }
  const previousRevision = room.revision ?? 0;
  room.updatedAt = Date.now();
  room.revision = previousRevision + 1;
  const client = stateRedis();
  if (!client) {
    const current = localRooms.get(room.id);
    if (current && current.revision > previousRevision) throw new Error('STALE_ROOM_WRITE');
    const currentMembers = new Set(
      current ? [...current.players, ...current.spectators].map((member) => member.key) : []
    );
    const members = [
      ...room.players.filter((player) => !player.eliminated),
      ...room.spectators,
    ];
    const reactivating = current?.status === 'finished' && room.status !== 'finished';
    for (const member of members) {
      const mappedRoomId = localIdentityRooms.get(member.key);
      if (isForeignOccupancyValue(mappedRoomId)) {
        // Seated in another room game: block new active members and rematches.
        if (room.status !== 'finished' && (!currentMembers.has(member.key) || reactivating)) {
          room.revision = previousRevision;
          throw new Error('ROOM_IDENTITY_CONFLICT');
        }
        continue;
      }
      const mappedRoom = mappedRoomId ? localRooms.get(mappedRoomId) : null;
      if (
        mappedRoomId &&
        mappedRoomId !== room.id &&
        mappedRoom &&
        mappedRoom.status !== 'finished' &&
        !currentMembers.has(member.key)
      ) {
        room.revision = previousRevision;
        throw new Error('ROOM_IDENTITY_CONFLICT');
      }
    }
    localRooms.set(room.id, structuredClone(room));
    if (room.targetPlayerId) {
      cacheRoomTarget(room.id, {
        round: room.round,
        targetPlayerId: room.targetPlayerId,
        maxGuesses: room.maxGuesses,
        guessIntervalMs: room.guessIntervalMs,
        roundDurationMs: room.roundDurationMs,
        gameMode: room.gameMode,
        currentTurnKey: room.currentTurnKey,
      });
    } else {
      roomTargetCache.delete(room.id);
    }
    for (const member of members) {
      const mappedRoomId = localIdentityRooms.get(member.key);
      if (isForeignOccupancyValue(mappedRoomId)) continue;
      const mappedRoom = mappedRoomId ? localRooms.get(mappedRoomId) : null;
      if (
        !mappedRoomId ||
        mappedRoomId === room.id ||
        !mappedRoom ||
        mappedRoom.status === 'finished'
      ) {
        localIdentityRooms.set(member.key, room.id);
      }
    }
    return;
  }
  const members = [
    ...room.players.filter((player) => !player.eliminated),
    ...room.spectators,
  ];
  const schedules: { score: number; value: string }[] = [];
  if (room.status === 'waiting' && room.matchmaking && room.readyCheckEndsAt) {
    schedules.push({
      score: room.readyCheckEndsAt,
      value: `ready|${room.id}|0`,
    });
  } else if (room.status === 'starting' && room.nextRoundAt) {
    schedules.push({
      score: room.nextRoundAt,
      value: `start|${room.id}|0`,
    });
  } else if (room.status === 'playing' && room.roundEndsAt) {
    schedules.push({
      score: room.roundEndsAt,
      value: `round|${room.id}|${room.round}`,
    });
  } else if (room.status === 'round_over' && room.nextRoundAt) {
    schedules.push({
      score: room.nextRoundAt,
      value: `next|${room.id}|${room.round}`,
    });
  } else if (room.status === 'finished') {
    schedules.push(
      { score: Date.now(), value: `persist|${room.id}|0` },
      { score: Date.now() + FINISHED_ROOM_TTL_MS, value: `cleanup|${room.id}|0` }
    );
  }
  for (const player of room.players) {
    if (!player.connected && player.disconnectDeadline) {
      schedules.push({
        score: player.disconnectDeadline,
        value: `disconnect|${room.id}|${player.key}`,
      });
    }
  }
  for (const spectator of room.spectators) {
    if (!spectator.connected && spectator.disconnectDeadline) {
      schedules.push({
        score: spectator.disconnectDeadline,
        value: `spectator|${room.id}|${spectator.key}`,
      });
    }
  }
  const result = await evalCachedStateScript(
    'room-save-v8',
    `local incoming = cjson.decode(ARGV[1])
     local identityCount = tonumber(ARGV[6])
     local metaKey = KEYS[4 + identityCount]
     local playersKey = KEYS[5 + identityCount]
     local guessesKey = KEYS[6 + identityCount]
     local eventsKey = KEYS[7 + identityCount]
     local spectatorsKey = KEYS[8 + identityCount]
     local currentRaw = redis.call('GET', KEYS[1])
     local current = nil
     local currentOk = false
     if currentRaw then
       currentOk, current = pcall(cjson.decode, currentRaw)
     end
     local currentRevision = currentOk and tonumber(current.revision or 0) or 0
     local hotRevision = tonumber(redis.call('HGET', metaKey, 'revision') or 0)
     if math.max(currentRevision, hotRevision) >= tonumber(incoming.revision or 0) then return 0 end
     local currentMembers = {}
     if currentOk then
       for _, member in ipairs(current.players or {}) do
         if member.eliminated ~= true then currentMembers[member.key] = true end
       end
       for _, member in ipairs(current.spectators or {}) do currentMembers[member.key] = true end
     end
     local incomingMembers = {}
     for _, member in ipairs(incoming.players or {}) do
       if member.eliminated ~= true then table.insert(incomingMembers, member) end
     end
     for _, member in ipairs(incoming.spectators or {}) do table.insert(incomingMembers, member) end
     local reactivating = currentOk and current.status == 'finished' and incoming.status ~= 'finished'
     for index, member in ipairs(incomingMembers) do
       local mappedRoomId = redis.call('GET', KEYS[3 + index])
       if mappedRoomId and string.find(mappedRoomId, '|', 1, true) then
         -- Seat held by another room game (图寻/卡牌连接): never overwritten here.
         if incoming.status ~= 'finished' and (not currentMembers[member.key] or reactivating) then return -1 end
       elseif mappedRoomId and mappedRoomId ~= ARGV[2] then
         local mappedRoomRaw = redis.call('GET', ARGV[8] .. mappedRoomId)
         local mappedStatus = redis.call('HGET', ARGV[8] .. mappedRoomId .. ':meta', 'status')
         if mappedStatus then
           if mappedStatus ~= 'finished' and not currentMembers[member.key] then return -1 end
         elseif mappedRoomRaw then
           local mappedOk, mappedRoom = pcall(cjson.decode, mappedRoomRaw)
           if mappedOk and mappedRoom.status ~= 'finished' and not currentMembers[member.key] then
             return -1
           end
         end
       end
     end
     redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3])
     local function nullableNumber(value)
       if value == nil or value == cjson.null then return '' end
       return tostring(value)
     end
     local function nullableJson(value)
       if value == nil or value == cjson.null then return '' end
       return cjson.encode(value)
     end
     local function nullableString(value)
       if value == nil or value == cjson.null then return '' end
       return tostring(value)
     end
     redis.call('HSET', metaKey,
       'targetPlayerId', nullableNumber(incoming.targetPlayerId),
       'status', incoming.status or '',
       'round', tostring(incoming.round or 0),
       'roundEndsAt', nullableNumber(incoming.roundEndsAt),
       'nextRoundAt', nullableNumber(incoming.nextRoundAt),
       'roundResult', nullableJson(incoming.roundResult),
     'matchResult', nullableJson(incoming.matchResult),
     'boType', tostring(incoming.boType or 1),
       'gameMode', incoming.gameMode or 'classic',
       'totalRounds', tostring(incoming.totalRounds or incoming.boType or 3),
       'maxPlayers', tostring(incoming.maxPlayers or 2),
       'currentTurnKey', nullableString(incoming.currentTurnKey),
       'teamScores', nullableJson(incoming.teamScores),
       'teamTurnKeys', nullableJson(incoming.teamTurnKeys),
       'teamGuesses', nullableJson(incoming.teamGuesses),
       'teamLastGuessAt', nullableJson(incoming.teamLastGuessAt),
       'teamExhausted', nullableJson(incoming.teamExhausted),
       'relaySolvedRounds', tostring(incoming.relaySolvedRounds or 0),
       'relayGuesses', nullableJson(incoming.relayGuesses),
       'maxGuesses', tostring(incoming.maxGuesses or 8),
       'guessIntervalMs', tostring(incoming.guessIntervalMs or 1500),
       'roundDurationMs', tostring(incoming.roundDurationMs or 120000),
       'revision', tostring(incoming.revision or 0),
       'updatedAt', tostring(incoming.updatedAt or 0))
     redis.call('DEL', playersKey, guessesKey, eventsKey, spectatorsKey)
     for _, player in ipairs(incoming.players or {}) do
       local playerGuesses = player.guesses or {}
       local metadata = {
         key=player.key, userId=player.userId, name=player.name,
          socketId=player.socketId, ready=player.ready, score=player.score,
          connected=player.connected, disconnectDeadline=player.disconnectDeadline,
          guessCount=#playerGuesses, guessTimes=player.guessTimes or {},
          lastGuessAt=player.lastGuessAt, skipped=player.skipped == true,
          eliminated=player.eliminated == true, eliminationReason=player.eliminationReason, team=player.team
       }
       redis.call('HSET', playersKey, player.key, cjson.encode(metadata))
       redis.call('HSET', guessesKey, player.key,
         #playerGuesses == 0 and '[]' or cjson.encode(playerGuesses))
     end
     for eventKey, eventIndex in pairs(incoming.eventResults or {}) do
       redis.call('HSET', eventsKey, eventKey, tostring(eventIndex))
     end
     for _, spectator in ipairs(incoming.spectators or {}) do
       redis.call('HSET', spectatorsKey, spectator.key, cjson.encode(spectator))
     end
     redis.call('EXPIRE', metaKey, ARGV[3])
     redis.call('EXPIRE', playersKey, ARGV[3])
     redis.call('EXPIRE', guessesKey, ARGV[3])
     redis.call('EXPIRE', eventsKey, ARGV[3])
     redis.call('EXPIRE', spectatorsKey, ARGV[3])
     if ARGV[4] == '1' then
       redis.call('ZREM', KEYS[2], ARGV[2])
     else
       redis.call('ZADD', KEYS[2], ARGV[5], ARGV[2])
     end
     for index = 1, identityCount do
       local identityKey = KEYS[3 + index]
       local mappedRoomId = redis.call('GET', identityKey)
       local canClaim = not mappedRoomId or mappedRoomId == ARGV[2]
       if mappedRoomId and string.find(mappedRoomId, '|', 1, true) then
         canClaim = false
       elseif not canClaim then
         local mappedRoomRaw = redis.call('GET', ARGV[8] .. mappedRoomId)
         local mappedStatus = redis.call('HGET', ARGV[8] .. mappedRoomId .. ':meta', 'status')
         if mappedStatus then
           canClaim = mappedStatus == 'finished'
         elseif not mappedRoomRaw then
           canClaim = true
         else
           local mappedOk, mappedRoom = pcall(cjson.decode, mappedRoomRaw)
           canClaim = not mappedOk or mappedRoom.status == 'finished'
         end
       end
       if canClaim then redis.call('SET', identityKey, ARGV[2], 'EX', ARGV[3]) end
     end
     local scheduleCount = tonumber(ARGV[7])
     local argumentIndex = 9
     for index = 1, scheduleCount do
       redis.call('ZADD', KEYS[3], ARGV[argumentIndex], ARGV[argumentIndex + 1])
       argumentIndex = argumentIndex + 2
     end
     return 1`,
    {
      keys: [
        roomKey(room.id),
        redisKey('presence:rooms'),
        redisKey('room:schedules'),
        ...members.map((member) => identityKey(member.key)),
        roomMetaKey(room.id),
        roomPlayersKey(room.id),
        roomGuessesKey(room.id),
        roomEventsKey(room.id),
        roomSpectatorsKey(room.id),
      ],
      arguments: [
        JSON.stringify(room),
        room.id,
        String(ROOM_TTL_SECONDS),
        room.status === 'finished' ? '1' : '0',
        String(room.updatedAt + ROOM_TTL_SECONDS * 1000),
        String(members.length),
        String(schedules.length),
        redisKey('room:'),
        ...schedules.flatMap((item) => [String(item.score), item.value]),
      ],
    }
  );
  if (Number(result) === -1) {
    room.revision = previousRevision;
    throw new Error('ROOM_IDENTITY_CONFLICT');
  }
  if (Number(result) !== 1) {
    room.revision = previousRevision;
    throw new Error('STALE_ROOM_WRITE');
  }
  if (room.targetPlayerId) {
    cacheRoomTarget(room.id, {
      round: room.round,
      targetPlayerId: room.targetPlayerId,
      maxGuesses: room.maxGuesses,
      guessIntervalMs: room.guessIntervalMs,
      roundDurationMs: room.roundDurationMs,
      gameMode: room.gameMode,
      currentTurnKey: room.currentTurnKey,
    });
  } else {
    roomTargetCache.delete(room.id);
  }
}

export async function deleteRoom(room: StoredRoom): Promise<void> {
  const identities = [...room.players, ...room.spectators].map((p) => p.key);
  const client = stateRedis();
  if (!client) {
    localRooms.delete(room.id);
    roomTargetCache.delete(room.id);
    for (const identity of identities) {
      if (localIdentityRooms.get(identity) === room.id) localIdentityRooms.delete(identity);
    }
    return;
  }
  await evalCachedStateScript(
    'room-delete-v1',
    `redis.call('DEL', KEYS[1])
     redis.call('DEL', KEYS[5], KEYS[6], KEYS[7], KEYS[8], KEYS[9])
     redis.call('ZREM', KEYS[2], ARGV[1])
     redis.call('ZREM', KEYS[3], ARGV[1])
     redis.call('ZREM', KEYS[4], ARGV[1])
     for index = 10, #KEYS do
       if redis.call('GET', KEYS[index]) == ARGV[1] then redis.call('DEL', KEYS[index]) end
     end
     return 1`,
    {
      keys: [
        roomKey(room.id),
        redisKey('rooms:active'),
        redisKey(`rooms:active:ip:${room.ownerIp}`),
        redisKey('presence:rooms'),
        roomMetaKey(room.id),
        roomPlayersKey(room.id),
        roomGuessesKey(room.id),
        roomEventsKey(room.id),
        roomSpectatorsKey(room.id),
        ...identities.map(identityKey),
      ],
      arguments: [room.id],
    }
  );
  roomTargetCache.delete(room.id);
}
