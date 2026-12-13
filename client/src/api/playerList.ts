import { api } from './client';

export interface PlayerSuggestion {
  id: number;
  nickname: string;
}

interface CachedPlayerList {
  version: string;
  players: PlayerSuggestion[];
}

export interface GamePlayer extends PlayerSuggestion {
  hasPhoto?: boolean;
}

interface CachedGridRoster {
  key: string;
  version: string;
  players: GamePlayer[];
}

interface GridMemoryEntry {
  version: string;
  players: GamePlayer[];
  validatedAt: number | null;
}

export function playerPhotoUrl(id: number, gridRoster?: string) {
  return '/api/players/' + id + '/photo' + (gridRoster ? '?gridRoster=' + encodeURIComponent(gridRoster) : '');
}

const STORAGE_KEY = 'player-list-v1';
const GRID_STORAGE_KEY = 'player-list-grid-v1';
const GRID_MEMORY_MAX = 4;
const GRID_STORAGE_MAX = 2;
const REVALIDATE_INTERVAL_MS = 30_000;
const LEET_EQUIVALENTS: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '2': 'z',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '6': 'g',
  '7': 't',
  '8': 'b',
  '9': 'g',
};
let memory: CachedPlayerList | null = null;
let loading: Promise<PlayerSuggestion[]> | null = null;
let validatedAt: number | null = null;
let cacheGeneration = 0;
const listeners = new Set<(players: PlayerSuggestion[]) => void>();

const gridMemory = new Map<string, GridMemoryEntry>();
const gridLoading = new Map<string, Promise<GamePlayer[]>>();
const gridListeners = new Map<string, Set<(players: GamePlayer[]) => void>>();
const chainLoading = new Map<string, Promise<GamePlayer[]>>();

function removeStored(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Browser storage may be unavailable; the in-memory cache still works.
  }
}

function writeStored(value: CachedPlayerList): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    // Keep serving the in-memory snapshot when persistence is unavailable.
  }
}

function removeStoredGridRosters(): void {
  try {
    localStorage.removeItem(GRID_STORAGE_KEY);
  } catch {
    // Browser storage may be unavailable; the in-memory cache still works.
  }
}

function readStoredGridRosters(): CachedGridRoster[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(GRID_STORAGE_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is CachedGridRoster =>
        Boolean(item)
        && typeof item === 'object'
        && typeof item.key === 'string'
        && item.key.length > 0
        && typeof item.version === 'string'
        && Array.isArray(item.players)
        && item.players.length > 0,
    );
  } catch {
    removeStoredGridRosters();
    return [];
  }
}

function writeStoredGridRoster(entry: CachedGridRoster): void {
  try {
    const existing = readStoredGridRosters().filter((item) => item.key !== entry.key);
    const next = [entry, ...existing].slice(0, GRID_STORAGE_MAX);
    localStorage.setItem(GRID_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Keep serving the in-memory snapshot when persistence is unavailable.
  }
}

function setGridMemoryEntry(key: string, entry: GridMemoryEntry): void {
  gridMemory.delete(key);
  gridMemory.set(key, entry);
  while (gridMemory.size > GRID_MEMORY_MAX) {
    const oldest = gridMemory.keys().next().value;
    if (oldest === undefined) break;
    gridMemory.delete(oldest);
  }
}

function readGridCached(key: string): GridMemoryEntry | null {
  const existing = gridMemory.get(key);
  if (existing) {
    // Refresh LRU recency on hit
    gridMemory.delete(key);
    gridMemory.set(key, existing);
    return existing;
  }
  const stored = readStoredGridRosters().find((item) => item.key === key);
  if (!stored) return null;
  const entry: GridMemoryEntry = {
    version: stored.version,
    players: stored.players,
    validatedAt: null,
  };
  setGridMemoryEntry(key, entry);
  return entry;
}

function publishGridRoster(key: string, players: GamePlayer[]): void {
  const group = gridListeners.get(key);
  if (!group) return;
  for (const listener of group) {
    try {
      listener(players);
    } catch {
      // One mounted consumer must not break cache refresh for the others.
    }
  }
}

async function refreshGridRoster(
  key: string,
  cached: GridMemoryEntry | null,
  generation: number,
): Promise<GamePlayer[]> {
  const response = cached?.version
    ? await api.get<{ version?: string; players: GamePlayer[] }>('/players/list', {
        params: { gridRoster: key },
        headers: { 'If-None-Match': `"players-${cached.version}"` },
        validateStatus: (status) => (status >= 200 && status < 300) || status === 304,
      })
    : await api.get<{ version?: string; players: GamePlayer[] }>('/players/list', {
        params: { gridRoster: key },
      });

  if (generation !== cacheGeneration) {
    return gridMemory.get(key)?.players ?? cached?.players ?? [];
  }

  if (response.status === 304 && cached) {
    const refreshed: GridMemoryEntry = { ...cached, validatedAt: performance.now() };
    setGridMemoryEntry(key, refreshed);
    return cached.players;
  }

  const players = response.data.players;
  const version = response.data.version != null ? String(response.data.version) : '';
  const next: GridMemoryEntry = {
    version,
    players,
    validatedAt: performance.now(),
  };
  setGridMemoryEntry(key, next);
  if (players.length > 0) {
    writeStoredGridRoster({ key, version, players });
  }
  if (!cached || cached.version !== next.version) {
    publishGridRoster(key, next.players);
  }
  return next.players;
}

function startGridRefresh(key: string, cached: GridMemoryEntry | null): Promise<GamePlayer[]> {
  const existing = gridLoading.get(key);
  if (existing) return existing;
  const task = refreshGridRoster(key, cached, cacheGeneration);
  gridLoading.set(key, task);
  void task.then(
    () => { if (gridLoading.get(key) === task) gridLoading.delete(key); },
    () => { if (gridLoading.get(key) === task) gridLoading.delete(key); },
  );
  return task;
}

function revalidateGridInBackground(key: string, cached: GridMemoryEntry): void {
  if (cached.validatedAt !== null && performance.now() - cached.validatedAt <= REVALIDATE_INTERVAL_MS) return;
  void startGridRefresh(key, cached).catch(() => undefined);
}

export function getCachedGamePlayerList(scope: 'gridRoster' | 'chainGame', key?: string): GamePlayer[] | null {
  if (scope !== 'gridRoster' || !key) return null;
  return readGridCached(key)?.players ?? null;
}

export function subscribeGamePlayerList(
  scope: 'gridRoster' | 'chainGame',
  key: string,
  listener: (players: GamePlayer[]) => void,
): () => void {
  if (scope !== 'gridRoster') return () => undefined;
  let group = gridListeners.get(key);
  if (!group) {
    group = new Set();
    gridListeners.set(key, group);
  }
  group.add(listener);
  return () => {
    const current = gridListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) gridListeners.delete(key);
  };
}

export function getGamePlayerList(scope: 'gridRoster' | 'chainGame', key: string): Promise<GamePlayer[]> {
  if (scope === 'gridRoster') {
    const cached = readGridCached(key);
    if (cached) {
      revalidateGridInBackground(key, cached);
      return Promise.resolve(cached.players);
    }
    return startGridRefresh(key, null);
  }

  // `chainGame` is private per active game turn: single-flight in-flight only, never cached in localStorage.
  const existing = chainLoading.get(key);
  if (existing) return existing;
  const task = api
    .get<{ players: GamePlayer[] }>('/players/list', { params: { chainGame: key } })
    .then((response) => response.data.players);
  chainLoading.set(key, task);
  void task.then(
    () => { if (chainLoading.get(key) === task) chainLoading.delete(key); },
    () => { if (chainLoading.get(key) === task) chainLoading.delete(key); },
  );
  return task;
}

function publish(players: PlayerSuggestion[]): void {
  for (const listener of listeners) {
    try {
      listener(players);
    } catch {
      // One mounted consumer must not break cache refresh for the others.
    }
  }
}

function readStored(): CachedPlayerList | null {
  if (memory) return memory;
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as CachedPlayerList | null;
    if (parsed?.players?.length) memory = parsed;
  } catch {
    removeStored();
  }
  return memory;
}

async function refresh(cached: CachedPlayerList | null, generation: number): Promise<PlayerSuggestion[]> {
  const response = await api.get('/players/list', {
    headers: cached ? { 'If-None-Match': `"players-${cached.version}"` } : undefined,
    validateStatus: (status) => (status >= 200 && status < 300) || status === 304,
  });
  if (generation !== cacheGeneration) return memory?.players ?? cached?.players ?? [];
  if (response.status === 304 && cached) {
    memory = cached;
    validatedAt = performance.now();
    return cached.players;
  }
  const next: CachedPlayerList = {
    version: String(response.data.version),
    players: response.data.players,
  };
  memory = next;
  validatedAt = performance.now();
  writeStored(next);
  if (!cached || cached.version !== next.version) publish(next.players);
  return next.players;
}

function startRefresh(cached: CachedPlayerList | null): Promise<PlayerSuggestion[]> {
  if (loading) return loading;
  const task = refresh(cached, cacheGeneration);
  loading = task;
  void task.then(
    () => { if (loading === task) loading = null; },
    () => { if (loading === task) loading = null; }
  );
  return task;
}

function revalidateInBackground(cached: CachedPlayerList): void {
  if (validatedAt !== null && performance.now() - validatedAt <= REVALIDATE_INTERVAL_MS) return;
  void startRefresh(cached).catch(() => undefined);
}

export async function getPlayerList(): Promise<PlayerSuggestion[]> {
  const cached = readStored();
  if (cached) {
    revalidateInBackground(cached);
    return cached.players;
  }
  return startRefresh(null);
}

export function subscribePlayerList(listener: (players: PlayerSuggestion[]) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function clearPlayerListCache(): void {
  cacheGeneration += 1;
  memory = null;
  loading = null;
  validatedAt = null;
  removeStored();
  gridMemory.clear();
  gridLoading.clear();
  chainLoading.clear();
  removeStoredGridRosters();
}

function normalizeSearch(value: string): string {
  return value.normalize('NFKC').trim().toLocaleLowerCase('en-US');
}

function areLeetCharactersEquivalent(left: string, right: string): boolean {
  if (left === right) return true;
  if (left === '1') return right === 'i' || right === 'l';
  if (right === '1') return left === 'i' || left === 'l';
  return LEET_EQUIVALENTS[left] === right || LEET_EQUIVALENTS[right] === left;
}

function leetMatchesAt(value: string, query: string, start: number): boolean {
  if (start + query.length > value.length) return false;
  for (let index = 0; index < query.length; index += 1) {
    if (!areLeetCharactersEquivalent(value[start + index], query[index])) return false;
  }
  return true;
}

function leetIncludes(value: string, query: string): boolean {
  for (let start = 0; start <= value.length - query.length; start += 1) {
    if (leetMatchesAt(value, query, start)) return true;
  }
  return false;
}

function matchScore(nickname: string, query: string): number {
  const name = normalizeSearch(nickname);
  if (name === query) return 0;
  if (name.length === query.length && leetMatchesAt(name, query, 0)) return 1;
  if (name.startsWith(query)) return 2;
  if (leetMatchesAt(name, query, 0)) return 3;
  if (name.includes(query)) return 4;
  if (leetIncludes(name, query)) return 5;
  return Number.POSITIVE_INFINITY;
}

export function searchPlayerList<T extends PlayerSuggestion>(
  players: T[],
  query: string,
  { limit = 10, ignoreSeparators = false }: { limit?: number; ignoreSeparators?: boolean } = {},
): T[] {
  const normalized = normalizeSearch(query);
  if (!normalized) return [];
  const compactQuery = ignoreSeparators ? normalized.replace(/[\s._-]+/g, '') : '';
  return players
    .map((player) => {
      const score = matchScore(player.nickname, normalized);
      if (Number.isFinite(score) || !compactQuery) return { player, score };
      return { player, score: 6 + matchScore(player.nickname.replace(/[\s._-]+/g, ''), compactQuery) };
    })
    .filter((entry) => Number.isFinite(entry.score))
    .sort((a, b) => a.score - b.score || a.player.nickname.localeCompare(b.player.nickname))
    .map((entry) => entry.player)
    .slice(0, limit);
}
