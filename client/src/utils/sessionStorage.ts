const roomKey = (prefix: string) => (userId?: number | null) => prefix + (userId ?? 'guest');

export const roomSessionKeys = {
  location: roomKey('location:room:'),
  timeline: roomKey('timeline:room:'),
  chain: roomKey('chain:room:'),
  card: roomKey('card-room:'),
};

export const GAME_SESSION_PREFIXES = [
  'friberg:session:',
  'csgofriberg_soup_session_',
  'card-pending:',
  'card-room:',
  'location:room:',
  'tuxun:',
  'timeline:',
  'chain:room:',
  'grid:selection:',
] as const;

export function readSession(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeSession(key: string, value: string | null): void {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    /* Session storage is optional. */
  }
}

export function removeSession(key: string): void {
  writeSession(key, null);
}

export const read = readSession;
export const write = writeSession;

export function clearAllGameSessionStorage(): void {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key && GAME_SESSION_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        sessionStorage.removeItem(key);
      }
    }
  } catch {
    /* Storage may be disabled. */
  }
}
