import {
  SOUP_FIELDS,
  SOUP_MAX_ATTEMPTS,
  type SoupDelta,
  type SoupEvent,
  type SoupField,
  type SoupGame,
  type SoupOptions,
  type SoupResponse,
} from '@friberg/shared-core';

export {
  SOUP_FIELDS,
  SOUP_MAX_ATTEMPTS,
  type SoupDelta,
  type SoupEvent,
  type SoupField,
  type SoupGame,
  type SoupOptions,
  type SoupResponse,
};

/** Merge a write response; null when a delta does not follow the held version. */
export function mergeSoup(current: SoupGame, data: SoupResponse): SoupGame | null {
  if (!('base' in data)) return data;
  if (data.gameId !== current.gameId || data.base !== current.version) return null;
  return {
    ...current,
    version: data.version, status: data.status,
    remainingQuestions: data.remainingQuestions, questionCount: data.questionCount, guessCount: data.guessCount,
    guessUnlocked: data.guessUnlocked,
    events: [...current.events, data.event],
    ...(data.answer ? { answer: data.answer } : {}),
    ...(data.recorded !== undefined ? { recorded: data.recorded } : {}),
  };
}
