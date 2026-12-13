import { evalStateScript, redisKey } from '../../redis';
import {
  FINISHED_ROOM_TTL_MS,
  ROOM_TTL_SECONDS,
  forgetRoomGuessTarget,
  normalizeGuessTimes,
  roomEventsKey,
  roomGuessesKey,
  roomKey,
  roomMetaKey,
  roomPlayersKey,
  roomSpectatorsKey,
  stateRedis,
  type ApplyRoomGuessInput,
  type ApplyRoomGuessResult,
  type StoredRelayGuess,
} from './types';
import { getRoom, saveRoom } from './repository';
import { withRoomLock } from './locks';

export const APPLY_ROOM_GUESS_HASH_SCRIPT = `local rateCount = redis.call('HINCRBY', KEYS[6], ARGV[1], 1)
if rateCount == 1 then redis.call('HEXPIRE', KEYS[6], ARGV[15], 'FIELDS', '1', ARGV[1]) end
if rateCount > tonumber(ARGV[14]) then
  return cjson.encode({kind='error', code='RATE_LIMITED'})
end
if redis.call('EXISTS', KEYS[5]) == 1 then
  return cjson.encode({kind='error', code='ROOM_BUSY'})
end
if redis.call('EXISTS', KEYS[1]) == 0 then
  return cjson.encode({kind='error', code='NO_ACTIVE_ROUND', reason='room_missing'})
end
local meta = redis.call('HMGET', KEYS[2], 'status', 'targetPlayerId', 'round', 'roundEndsAt', 'revision', 'boType')
if not meta[1] or redis.call('HLEN', KEYS[7]) == 0 then
  return cjson.encode({kind='error', code='HOT_STATE_MISSING', reason='room_hot_state_missing'})
end
local identity = ARGV[1]
local eventKey = identity .. ':' .. ARGV[5]
local playerRaw = redis.call('HGET', KEYS[7], identity)
if not playerRaw then
  return cjson.encode({kind='error', code='NO_ACTIVE_ROUND', reason='player_missing'})
end
local playerOk, player = pcall(cjson.decode, playerRaw)
if not playerOk then
  return cjson.encode({kind='error', code='INTERNAL_ERROR', reason='invalid_player_state'})
end
local guessesRaw = redis.call('HGET', KEYS[8], identity) or '[]'
local guessesOk, guesses = pcall(cjson.decode, guessesRaw)
if not guessesOk or type(guesses) ~= 'table' then
  return cjson.encode({kind='error', code='INTERNAL_ERROR', reason='invalid_guess_state'})
end
local previousIndex = redis.call('HGET', KEYS[9], eventKey)
if previousIndex then
  local previous = guesses[tonumber(previousIndex) + 1]
  if not previous then
    return cjson.encode({kind='error', code='NO_ACTIVE_ROUND', reason='event_result_missing'})
  end
  return cjson.encode({
    kind='duplicate', feedback=previous, round=tonumber(meta[3]),
    revision=tonumber(meta[5] or 0)
  })
end
if meta[1] ~= 'playing' or not meta[2] or meta[2] == '' then
  return cjson.encode({kind='error', code='NO_ACTIVE_ROUND', reason='round_not_playing'})
end
if tonumber(meta[3]) ~= tonumber(ARGV[3]) then
  return cjson.encode({kind='error', code='STALE_ROUND', reason='round_id_mismatch'})
end
if tonumber(meta[2]) ~= tonumber(ARGV[6]) then
  return cjson.encode({kind='error', code='STALE_ROUND', reason='target_changed'})
end
if meta[4] and meta[4] ~= '' and tonumber(meta[4]) <= tonumber(ARGV[9]) then
  return cjson.encode({kind='error', code='NO_ACTIVE_ROUND', reason='deadline_passed'})
end
if player.socketId ~= ARGV[2] then return cjson.encode({kind='error', code='STALE_CONNECTION'}) end
if player.eliminated == true then return cjson.encode({kind='error', code='PLAYER_ELIMINATED'}) end
if player.skipped == true then return cjson.encode({kind='error', code='ROUND_SKIPPED'}) end
if #guesses >= tonumber(ARGV[7]) then return cjson.encode({kind='error', code='GUESS_LIMIT_REACHED'}) end
for _, previous in ipairs(guesses) do
  if tonumber(previous.playerId) == tonumber(ARGV[4]) then
    return cjson.encode({kind='error', code='ALREADY_GUESSED'})
  end
end
local lastGuessAt = tonumber(player.lastGuessAt) or 0
local minGuessInterval = tonumber(ARGV[16]) or 0
if lastGuessAt > 0 and tonumber(ARGV[9]) - lastGuessAt < minGuessInterval then
  return cjson.encode({
    kind='error', code='GUESS_COOLDOWN',
    retryAfterMs=minGuessInterval - (tonumber(ARGV[9]) - lastGuessAt)
  })
end
local feedback = cjson.decode(ARGV[8])
local guessTimes = player.guessTimes or {}
if type(guessTimes) ~= 'table' then guessTimes = {} end
while #guessTimes < #guesses do table.insert(guessTimes, cjson.null) end
while #guessTimes > #guesses do table.remove(guessTimes) end
local now = tonumber(ARGV[9])
local roundDuration = math.max(0, tonumber(ARGV[17]) or 0)
local guessTime = 0
if meta[4] and meta[4] ~= '' then
  guessTime = now - (tonumber(meta[4]) - roundDuration)
  if guessTime < 0 then guessTime = 0 end
  if guessTime > roundDuration then guessTime = roundDuration end
end
table.insert(guesses, feedback)
table.insert(guessTimes, guessTime)
local guessCount = #guesses
redis.call('HSET', KEYS[8], identity, cjson.encode(guesses))
redis.call('HSET', KEYS[9], eventKey, guessCount - 1)
player.guessCount = guessCount
player.lastGuessAt = tonumber(ARGV[9])
player.guessTimes = guessTimes
if feedback.correct == true then player.score = tonumber(player.score or 0) + 1 end
redis.call('HSET', KEYS[7], identity, cjson.encode(player))
local allDone = true
local anySkipped = false
local playerKeys = {}
local playerStates = redis.call('HGETALL', KEYS[7])
for index = 1, #playerStates, 2 do
  local stateOk, candidate = pcall(cjson.decode, playerStates[index + 1])
  if stateOk and candidate.eliminated ~= true then table.insert(playerKeys, playerStates[index]) end
  if stateOk and candidate.eliminated ~= true and candidate.skipped == true then anySkipped = true end
  if not stateOk or (candidate.eliminated ~= true and candidate.skipped ~= true and tonumber(candidate.guessCount or 0) < tonumber(ARGV[7])) then
    allDone = false
  end
end
local shouldFinish = feedback.correct == true or allDone
local matchOver = false
local status = meta[1]
local roundEndsAt = meta[4] or ''
local nextRoundAt = ''
local roundResult = ''
local matchResult = ''
if shouldFinish then
  matchOver = feedback.correct == true and tonumber(player.score or 0) >= math.ceil(tonumber(meta[6] or 1) / 2)
  roundEndsAt = ''
  if matchOver then
    status = 'finished'
    matchResult = cjson.encode({winnerKey=identity, reason='score'})
  else
    status = 'round_over'
    nextRoundAt = tostring(tonumber(ARGV[9]) + tonumber(ARGV[10]))
  end
  roundResult = cjson.encode({
    round=tonumber(meta[3]),
    winnerKey=feedback.correct == true and identity or cjson.null,
    reason=feedback.correct == true and 'guessed' or (anySkipped and 'skipped' or 'exhausted'),
    matchOver=matchOver,
    nextRoundAt=nextRoundAt == '' and cjson.null or tonumber(nextRoundAt)
  })
end
local revision = tonumber(meta[5] or 0) + 1
redis.call('HSET', KEYS[2],
  'targetPlayerId', meta[2], 'status', status, 'round', meta[3],
  'roundEndsAt', roundEndsAt, 'nextRoundAt', nextRoundAt,
  'roundResult', roundResult, 'matchResult', matchResult,
  'boType', meta[6], 'revision', revision, 'updatedAt', now)
redis.call('EXPIRE', KEYS[1], ARGV[11])
redis.call('EXPIRE', KEYS[2], ARGV[11])
redis.call('EXPIRE', KEYS[7], ARGV[11])
redis.call('EXPIRE', KEYS[8], ARGV[11])
redis.call('EXPIRE', KEYS[9], ARGV[11])
redis.call('EXPIRE', KEYS[10], ARGV[11])
if status == 'finished' then
  redis.call('ZREM', KEYS[3], ARGV[12])
  redis.call('ZADD', KEYS[4], ARGV[9], 'persist|' .. ARGV[12] .. '|0')
  redis.call('ZADD', KEYS[4], tonumber(ARGV[9]) + tonumber(ARGV[13]), 'cleanup|' .. ARGV[12] .. '|0')
else
  redis.call('ZADD', KEYS[3], tonumber(ARGV[9]) + tonumber(ARGV[11]) * 1000, ARGV[12])
  if shouldFinish then redis.call('ZADD', KEYS[4], tonumber(nextRoundAt), 'next|' .. ARGV[12] .. '|' .. tostring(meta[3])) end
end
return cjson.encode({
  kind='applied', feedback=feedback, round=tonumber(meta[3]),
  correct=feedback.correct == true, shouldFinish=shouldFinish, matchOver=matchOver,
  revision=revision, playerKeys=playerKeys
})
`;

export const APPLY_RELAY_GUESS_HASH_SCRIPT = `local rateCount = redis.call('HINCRBY', KEYS[6], ARGV[1], 1)
if rateCount == 1 then redis.call('HEXPIRE', KEYS[6], ARGV[15], 'FIELDS', '1', ARGV[1]) end
if rateCount > tonumber(ARGV[14]) then return cjson.encode({kind='error', code='RATE_LIMITED'}) end
if redis.call('EXISTS', KEYS[5]) == 1 then return cjson.encode({kind='error', code='ROOM_BUSY'}) end
if redis.call('EXISTS', KEYS[1]) == 0 then return cjson.encode({kind='error', code='NO_ACTIVE_ROUND', reason='room_missing'}) end
local meta = redis.call('HMGET', KEYS[2], 'status', 'targetPlayerId', 'round', 'roundEndsAt', 'revision', 'totalRounds', 'currentTurnKey', 'relaySolvedRounds', 'relayGuesses', 'gameMode')
if not meta[1] or redis.call('HLEN', KEYS[7]) == 0 then return cjson.encode({kind='error', code='HOT_STATE_MISSING'}) end
if meta[10] ~= 'relay' then return cjson.encode({kind='error', code='NO_ACTIVE_ROUND', reason='not_relay'}) end
local identity = ARGV[1]
local eventKey = identity .. ':' .. ARGV[5]
local playerRaw = redis.call('HGET', KEYS[7], identity)
if not playerRaw then return cjson.encode({kind='error', code='NO_ACTIVE_ROUND', reason='player_missing'}) end
local playerOk, player = pcall(cjson.decode, playerRaw)
if not playerOk then return cjson.encode({kind='error', code='INTERNAL_ERROR', reason='invalid_player_state'}) end
local relayGuesses = {}
if meta[9] and meta[9] ~= '' then
  local guessesOk, decoded = pcall(cjson.decode, meta[9])
  if not guessesOk or type(decoded) ~= 'table' then return cjson.encode({kind='error', code='INTERNAL_ERROR', reason='invalid_relay_guesses'}) end
  relayGuesses = decoded
end
local previousIndex = redis.call('HGET', KEYS[9], eventKey)
if previousIndex then
  local previous = relayGuesses[tonumber(previousIndex) + 1]
  if not previous then return cjson.encode({kind='error', code='NO_ACTIVE_ROUND', reason='event_result_missing'}) end
  return cjson.encode({kind='duplicate', feedback=previous.feedback, relayGuess=previous, round=tonumber(meta[3]), revision=tonumber(meta[5] or 0)})
end
if meta[1] ~= 'playing' or not meta[2] or meta[2] == '' then return cjson.encode({kind='error', code='NO_ACTIVE_ROUND', reason='round_not_playing'}) end
if tonumber(meta[3]) ~= tonumber(ARGV[3]) or tonumber(meta[2]) ~= tonumber(ARGV[6]) then return cjson.encode({kind='error', code='STALE_ROUND'}) end
local now = tonumber(ARGV[9])
if meta[4] and meta[4] ~= '' and tonumber(meta[4]) <= now then return cjson.encode({kind='error', code='NO_ACTIVE_ROUND', reason='deadline_passed'}) end
if player.socketId ~= ARGV[2] then return cjson.encode({kind='error', code='STALE_CONNECTION'}) end
if meta[7] ~= identity then return cjson.encode({kind='error', code='NOT_YOUR_TURN'}) end
if #relayGuesses >= tonumber(ARGV[7]) then return cjson.encode({kind='error', code='GUESS_LIMIT_REACHED'}) end
for _, previous in ipairs(relayGuesses) do
  if tonumber(previous.playerId) == tonumber(ARGV[4]) then return cjson.encode({kind='error', code='ALREADY_GUESSED'}) end
end
local last = relayGuesses[#relayGuesses]
local lastGuessAt = last and tonumber(last.guessedAt) or 0
local minGuessInterval = tonumber(ARGV[16]) or 0
if lastGuessAt > 0 and now - lastGuessAt < minGuessInterval then
  return cjson.encode({kind='error', code='GUESS_COOLDOWN', retryAfterMs=minGuessInterval - (now - lastGuessAt)})
end
local feedback = cjson.decode(ARGV[8])
local roundDuration = math.max(0, tonumber(ARGV[17]) or 0)
local guessTime = 0
if meta[4] and meta[4] ~= '' then
  guessTime = now - (tonumber(meta[4]) - roundDuration)
  if guessTime < 0 then guessTime = 0 end
  if guessTime > roundDuration then guessTime = roundDuration end
end
local relayGuess = {actorKey=identity, playerId=tonumber(ARGV[4]), feedback=feedback, guessedAt=now, guessTime=guessTime}
table.insert(relayGuesses, relayGuess)
redis.call('HSET', KEYS[9], eventKey, #relayGuesses - 1)
local playerGuessesRaw = redis.call('HGET', KEYS[8], identity) or '[]'
local playerGuessesOk, playerGuesses = pcall(cjson.decode, playerGuessesRaw)
if not playerGuessesOk or type(playerGuesses) ~= 'table' then playerGuesses = {} end
table.insert(playerGuesses, feedback)
local guessTimes = player.guessTimes or {}
if type(guessTimes) ~= 'table' then guessTimes = {} end
table.insert(guessTimes, guessTime)
player.guessCount = #playerGuesses
player.guessTimes = guessTimes
player.lastGuessAt = now
redis.call('HSET', KEYS[8], identity, cjson.encode(playerGuesses))
redis.call('HSET', KEYS[7], identity, cjson.encode(player))
local solved = tonumber(meta[8] or 0)
if feedback.correct == true then solved = solved + 1 end
local shouldFinish = feedback.correct == true or #relayGuesses >= tonumber(ARGV[7])
local matchOver = shouldFinish and tonumber(meta[3]) >= tonumber(meta[6] or 3)
local status = meta[1]
local roundEndsAt = meta[4] or ''
local nextRoundAt = ''
local roundResult = ''
local matchResult = ''
local nextTurn = meta[7]
if shouldFinish then
  roundEndsAt = ''
  nextTurn = ''
  status = matchOver and 'finished' or 'round_over'
  if not matchOver then nextRoundAt = tostring(now + tonumber(ARGV[10])) end
  roundResult = cjson.encode({round=tonumber(meta[3]), winnerKey=cjson.null, reason=feedback.correct == true and 'guessed' or 'exhausted', matchOver=matchOver, nextRoundAt=nextRoundAt == '' and cjson.null or tonumber(nextRoundAt)})
  if matchOver then matchResult = cjson.encode({winnerKey=cjson.null, reason='cooperative_score', forfeitedKey=cjson.null}) end
else
  local keys = redis.call('HKEYS', KEYS[7])
  table.sort(keys)
  for index, key in ipairs(keys) do
    if key == identity then
      nextTurn = keys[(index % #keys) + 1]
      break
    end
  end
end
local revision = tonumber(meta[5] or 0) + 1
redis.call('HSET', KEYS[2], 'status', status, 'roundEndsAt', roundEndsAt, 'nextRoundAt', nextRoundAt, 'roundResult', roundResult, 'matchResult', matchResult, 'currentTurnKey', nextTurn, 'relaySolvedRounds', solved, 'relayGuesses', cjson.encode(relayGuesses), 'revision', revision, 'updatedAt', now)
redis.call('EXPIRE', KEYS[1], ARGV[11])
redis.call('EXPIRE', KEYS[2], ARGV[11])
redis.call('EXPIRE', KEYS[7], ARGV[11])
redis.call('EXPIRE', KEYS[8], ARGV[11])
redis.call('EXPIRE', KEYS[9], ARGV[11])
redis.call('EXPIRE', KEYS[10], ARGV[11])
if status == 'finished' then
  redis.call('ZREM', KEYS[3], ARGV[12])
  redis.call('ZADD', KEYS[4], now, 'persist|' .. ARGV[12] .. '|0')
  redis.call('ZADD', KEYS[4], now + tonumber(ARGV[13]), 'cleanup|' .. ARGV[12] .. '|0')
else
  redis.call('ZADD', KEYS[3], now + tonumber(ARGV[11]) * 1000, ARGV[12])
  if shouldFinish then redis.call('ZADD', KEYS[4], tonumber(nextRoundAt), 'next|' .. ARGV[12] .. '|' .. tostring(meta[3])) end
end
return cjson.encode({kind='applied', feedback=feedback, relayGuess=relayGuess, round=tonumber(meta[3]), correct=feedback.correct == true, shouldFinish=shouldFinish, matchOver=matchOver, revision=revision, playerKeys=redis.call('HKEYS', KEYS[7])})`;

export async function applyRelay2v2Guess(input: ApplyRoomGuessInput): Promise<ApplyRoomGuessResult> {
  const result = await withRoomLock(input.roomId, (room): ApplyRoomGuessResult => {
    const player = room.players.find((candidate) => candidate.key === input.identity);
    const team = player?.team;
    if (!player || !team) return { kind: 'error', code: 'TEAM_NOT_SELECTED' };
    const eventKey = `${input.identity}:${input.eventId}`;
    const previousIndex = room.eventResults[eventKey];
    if (previousIndex !== undefined) {
      const previous = room.teamGuesses[team][previousIndex];
      return previous ? { kind: 'duplicate', feedback: previous.feedback, relayGuess: previous, round: room.round, revision: room.revision } : { kind: 'error', code: 'NO_ACTIVE_ROUND' };
    }
    if (room.status !== 'playing' || !room.targetPlayerId) return { kind: 'error', code: 'NO_ACTIVE_ROUND' };
    if (room.round !== input.expectedRound || room.targetPlayerId !== input.targetPlayerId) return { kind: 'error', code: 'STALE_ROUND' };
    const now = Date.now();
    if (room.roundEndsAt && room.roundEndsAt <= now) return { kind: 'error', code: 'NO_ACTIVE_ROUND', reason: 'deadline_passed' };
    if (player.socketId !== input.socketId) return { kind: 'error', code: 'STALE_CONNECTION' };
    if (player.eliminated) return { kind: 'error', code: 'PLAYER_ELIMINATED' };
    if (room.teamTurnKeys[team] !== input.identity) return { kind: 'error', code: 'NOT_YOUR_TURN' };
    const guesses = room.teamGuesses[team];
    if (room.teamExhausted[team] || guesses.length >= input.maxGuesses) return { kind: 'error', code: 'GUESS_LIMIT_REACHED' };
    if (guesses.some((guess) => guess.playerId === input.feedback.playerId)) return { kind: 'error', code: 'ALREADY_GUESSED' };
    const lastGuessAt = room.teamLastGuessAt[team] ?? 0;
    if (lastGuessAt && now - lastGuessAt < input.minGuessIntervalMs) return { kind: 'error', code: 'GUESS_COOLDOWN', retryAfterMs: input.minGuessIntervalMs - (now - lastGuessAt) };
    const guessTime = Math.max(0, Math.min(input.roundDurationMs, now - ((room.roundEndsAt ?? now) - input.roundDurationMs)));
    const relayGuess: StoredRelayGuess = { actorKey: input.identity, playerId: input.feedback.playerId, feedback: input.feedback, guessedAt: now, guessTime };
    guesses.push(relayGuess);
    room.eventResults[eventKey] = guesses.length - 1;
    player.guesses.push(input.feedback);
    player.guessTimes.push(guessTime);
    player.lastGuessAt = now;
    room.teamLastGuessAt[team] = now;
    const teamDone = input.feedback.correct || guesses.length >= input.maxGuesses;
    if (teamDone) room.teamExhausted[team] = true;
    let matchOver = false;
    if (input.feedback.correct) {
      room.teamScores[team] += 1;
      room.roundEndsAt = null;
      room.currentTurnKey = null;
      room.teamTurnKeys = { a: null, b: null };
      room.status = room.teamScores[team] >= Math.ceil(room.boType / 2) ? 'finished' : 'round_over';
      room.nextRoundAt = room.status === 'finished' ? null : now + input.nextRoundDelayMs;
      matchOver = room.status === 'finished';
      room.roundResult = { round: room.round, winnerKey: null, winnerTeam: team, reason: 'guessed', matchOver, nextRoundAt: room.nextRoundAt };
      if (matchOver) room.matchResult = { winnerKey: null, winnerTeam: team, winnerKeys: room.players.filter((candidate) => candidate.team === team).map((candidate) => candidate.key), reason: 'score', forfeitedKey: null };
    } else {
      const teamMembers = room.players.filter((candidate) => candidate.team === team && !candidate.eliminated);
      const next = teamMembers.find((candidate) => candidate.key !== input.identity)?.key ?? input.identity;
      room.teamTurnKeys[team] = room.teamExhausted[team] ? null : next;
      if (room.teamExhausted.a && room.teamExhausted.b) {
        room.roundEndsAt = null;
        room.teamTurnKeys = { a: null, b: null };
        room.status = 'round_over';
        room.nextRoundAt = now + input.nextRoundDelayMs;
        room.roundResult = { round: room.round, winnerKey: null, winnerTeam: null, reason: 'exhausted', matchOver: false, nextRoundAt: room.nextRoundAt };
      }
    }
    const shouldFinish = input.feedback.correct || (room.teamExhausted.a && room.teamExhausted.b);
    return { kind: 'applied', feedback: input.feedback, relayGuess, round: room.round, correct: input.feedback.correct, shouldFinish, matchOver, revision: room.revision, playerKeys: room.players.map((candidate) => candidate.key), room };
  }, (value) => value.kind === 'applied');
  if (result?.kind === 'applied' && result.room) result.revision = result.room.revision;
  return result ?? { kind: 'error', code: 'NO_ACTIVE_ROUND' };
}

export async function applyRoomGuess(input: ApplyRoomGuessInput): Promise<ApplyRoomGuessResult> {
  if (input.gameMode === 'relay2v2') return applyRelay2v2Guess(input);
  const client = stateRedis();
  if (!client) {
    const result = await withRoomLock(input.roomId, (room): ApplyRoomGuessResult => {
      const eventKey = `${input.identity}:${input.eventId}`;
      const player = room.players.find((candidate) => candidate.key === input.identity);
      if (!player) return { kind: 'error', code: 'NO_ACTIVE_ROUND', reason: 'player_missing' };
      const previousIndex = room.eventResults[eventKey];
      if (previousIndex !== undefined) {
        const previous = input.gameMode === 'relay'
          ? room.relayGuesses[previousIndex]?.feedback
          : player.guesses[previousIndex];
        return previous
          ? {
              kind: 'duplicate',
              feedback: previous,
              relayGuess: input.gameMode === 'relay'
                ? room.relayGuesses[previousIndex]
                : undefined,
              round: room.round,
              revision: room.revision,
            }
          : { kind: 'error', code: 'NO_ACTIVE_ROUND', reason: 'event_result_missing' };
      }
      if (room.status !== 'playing' || !room.targetPlayerId) {
        return { kind: 'error', code: 'NO_ACTIVE_ROUND', reason: 'round_not_playing' };
      }
      if (room.round !== input.expectedRound || room.targetPlayerId !== input.targetPlayerId) {
        return { kind: 'error', code: 'STALE_ROUND', reason: 'round_id_mismatch' };
      }
      const now = Date.now();
      if (room.roundEndsAt && room.roundEndsAt <= now) {
        return { kind: 'error', code: 'NO_ACTIVE_ROUND', reason: 'deadline_passed' };
      }
      if (player.socketId !== input.socketId) return { kind: 'error', code: 'STALE_CONNECTION' };
      if (player.eliminated) return { kind: 'error', code: 'PLAYER_ELIMINATED' };
      if (input.gameMode === 'relay') {
        if (room.gameMode !== 'relay' || room.currentTurnKey !== input.identity) return { kind: 'error', code: 'NOT_YOUR_TURN' };
        if (room.relayGuesses.length >= input.maxGuesses) return { kind: 'error', code: 'GUESS_LIMIT_REACHED' };
        if (room.relayGuesses.some((guess) => guess.playerId === input.feedback.playerId)) return { kind: 'error', code: 'ALREADY_GUESSED' };
        const lastGuessAt = room.relayGuesses.at(-1)?.guessedAt ?? 0;
        if (lastGuessAt && now - lastGuessAt < input.minGuessIntervalMs) return { kind: 'error', code: 'GUESS_COOLDOWN', retryAfterMs: input.minGuessIntervalMs - (now - lastGuessAt) };
        const guessTime = Math.max(0, Math.min(input.roundDurationMs, now - ((room.roundEndsAt ?? now) - input.roundDurationMs)));
        const relayGuess: StoredRelayGuess = { actorKey: input.identity, playerId: input.feedback.playerId, feedback: input.feedback, guessedAt: now, guessTime };
        room.relayGuesses.push(relayGuess);
        room.eventResults[eventKey] = room.relayGuesses.length - 1;
        player.guesses.push(input.feedback);
        player.guessTimes.push(guessTime);
        player.lastGuessAt = now;
        if (input.feedback.correct) room.relaySolvedRounds += 1;
        const shouldFinish = input.feedback.correct || room.relayGuesses.length >= input.maxGuesses;
        const matchOver = shouldFinish && room.round >= room.totalRounds;
        if (shouldFinish) {
          room.roundEndsAt = null;
          room.currentTurnKey = null;
          room.status = matchOver ? 'finished' : 'round_over';
          room.nextRoundAt = matchOver ? null : now + input.nextRoundDelayMs;
          room.roundResult = { round: room.round, winnerKey: null, reason: input.feedback.correct ? 'guessed' : 'exhausted', matchOver, nextRoundAt: room.nextRoundAt };
          if (matchOver) room.matchResult = { winnerKey: null, reason: 'cooperative_score', forfeitedKey: null };
        } else {
          const relayPlayerKeys = room.players
            .filter((candidate) => !candidate.eliminated)
            .map((candidate) => candidate.key)
            .sort();
          const currentIndex = relayPlayerKeys.indexOf(input.identity);
          room.currentTurnKey = currentIndex >= 0
            ? relayPlayerKeys[(currentIndex + 1) % relayPlayerKeys.length] ?? null
            : null;
        }
        return { kind: 'applied', feedback: input.feedback, relayGuess, round: room.round, correct: input.feedback.correct, shouldFinish, matchOver, revision: room.revision, playerKeys: room.players.map((candidate) => candidate.key), room };
      }
      if (player.skipped) return { kind: 'error', code: 'ROUND_SKIPPED' };
      if (player.guesses.length >= input.maxGuesses) {
        return { kind: 'error', code: 'GUESS_LIMIT_REACHED' };
      }
      if (player.guesses.some((previous) => previous.playerId === input.feedback.playerId)) {
        return { kind: 'error', code: 'ALREADY_GUESSED' };
      }
      const elapsed = player.lastGuessAt ? now - player.lastGuessAt : input.minGuessIntervalMs;
      if (elapsed < input.minGuessIntervalMs) {
        return {
          kind: 'error',
          code: 'GUESS_COOLDOWN',
          retryAfterMs: input.minGuessIntervalMs - elapsed,
        };
      }
      player.guessTimes = normalizeGuessTimes(player.guessTimes, player.guesses.length);
      const roundDurationMs = Math.max(0, Math.floor(input.roundDurationMs));
      const roundStartedAt = room.roundEndsAt === null ? now : room.roundEndsAt - roundDurationMs;
      const guessTime = Math.max(0, Math.min(roundDurationMs, Math.floor(now - roundStartedAt)));
      player.guesses.push(input.feedback);
      player.guessTimes.push(guessTime);
      player.lastGuessAt = now;
      room.eventResults[eventKey] = player.guesses.length - 1;
      const activePlayers = room.players.filter((candidate) => !candidate.eliminated);
      const allDone = activePlayers.every(
        (candidate) => candidate.skipped || candidate.guesses.length >= input.maxGuesses
      );
      const shouldFinish = input.feedback.correct || allDone;
      let matchOver = false;
      if (shouldFinish) {
        if (input.feedback.correct) player.score += 1;
        matchOver = input.feedback.correct && player.score >= Math.ceil(room.boType / 2);
        room.roundEndsAt = null;
        if (matchOver) {
          room.status = 'finished';
          room.nextRoundAt = null;
          room.matchResult = {
            winnerKey: input.identity,
            reason: 'score',
            forfeitedKey: null,
          };
        } else {
          room.status = 'round_over';
          room.nextRoundAt = Date.now() + input.nextRoundDelayMs;
        }
        room.roundResult = {
          round: room.round,
          winnerKey: input.feedback.correct ? input.identity : null,
          reason: input.feedback.correct
            ? 'guessed'
            : activePlayers.some((candidate) => candidate.skipped) ? 'skipped' : 'exhausted',
          matchOver,
          nextRoundAt: room.nextRoundAt,
        };
      }
      return {
        kind: 'applied',
        feedback: input.feedback,
        round: room.round,
        correct: input.feedback.correct,
        shouldFinish,
        matchOver,
        revision: room.revision,
        playerKeys: room.players.filter((candidate) => !candidate.eliminated).map((candidate) => candidate.key),
        room,
      };
    }, (value) => value.kind === 'applied');
    if (!result) return { kind: 'error', code: 'NO_ACTIVE_ROUND', reason: 'room_missing' };
    return result;
  }
  const now = Date.now();
  const rateBucket = Math.floor(now / (input.rateWindowSeconds * 1000));
  const keys = [
    roomKey(input.roomId),
    roomMetaKey(input.roomId),
    redisKey('presence:rooms'),
    redisKey('room:schedules'),
    redisKey(`lock:room:${input.roomId}`),
    redisKey(`rl:socket:guess:${rateBucket}`),
    roomPlayersKey(input.roomId),
    roomGuessesKey(input.roomId),
    roomEventsKey(input.roomId),
    roomSpectatorsKey(input.roomId),
  ];
  const args = [
    input.identity,
    input.socketId,
    String(input.expectedRound),
    String(input.feedback.playerId),
    input.eventId,
    String(input.targetPlayerId),
    String(input.maxGuesses),
    JSON.stringify(input.feedback),
    String(now),
    String(input.nextRoundDelayMs),
    String(ROOM_TTL_SECONDS),
    input.roomId,
    String(FINISHED_ROOM_TTL_MS),
    String(input.rateLimit),
    String(input.rateWindowSeconds + 1),
    String(input.minGuessIntervalMs),
    String(input.roundDurationMs),
  ];
  const scriptName = input.gameMode === 'relay' ? 'apply-relay-guess-hash-v2' : 'apply-room-guess-hash-v5';
  const script = input.gameMode === 'relay' ? APPLY_RELAY_GUESS_HASH_SCRIPT : APPLY_ROOM_GUESS_HASH_SCRIPT;
  let result = await evalStateScript(scriptName, script, keys, args);
  if (typeof result !== 'string') throw new Error('INVALID_GUESS_RESULT');
  let parsed = JSON.parse(result) as ApplyRoomGuessResult;
  // A cached target can be stale when another instance saved the round (e.g. a rematch).
  if (parsed.kind === 'error' && parsed.reason === 'target_changed') forgetRoomGuessTarget(input.roomId);
  if (parsed.kind === 'error' && parsed.code === 'HOT_STATE_MISSING') {
    const room = await getRoom(input.roomId);
    if (!room) return { kind: 'error', code: 'NO_ACTIVE_ROUND', reason: 'room_missing' };
    await saveRoom(room);
    result = await evalStateScript(scriptName, script, keys, args);
    if (typeof result !== 'string') throw new Error('INVALID_GUESS_RESULT');
    parsed = JSON.parse(result) as ApplyRoomGuessResult;
  }
  if (parsed.kind === 'applied' && (parsed.shouldFinish || input.gameMode === 'relay')) {
    const room = await getRoom(input.roomId);
    if (!room) return { kind: 'error', code: 'NO_ACTIVE_ROUND', reason: 'room_missing' };
    parsed.room = room;
  }
  return parsed;
}
