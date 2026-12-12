import type { ComponentType } from 'react';

export type LazyModule<T extends ComponentType<any> = ComponentType<any>> = {
  default: T;
};

export type ModuleLoader<T extends ComponentType<any> = ComponentType<any>> = () => Promise<LazyModule<T>>;

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

interface NavigatorWithConnection extends Navigator {
  connection?: NetworkInformationLike;
}

export interface ModulePreloader<K extends string> {
  load: <T extends K>(key: T) => Promise<LazyModule>;
  preload: (key: K) => Promise<void>;
  schedule: (keys: readonly K[]) => () => void;
  isLoaded: (key: K) => boolean;
  reset: () => void;
}

const IDLE_TIMEOUT_MS = 2_500;
const FALLBACK_DELAY_MS = 300;
const STEP_FALLBACK_DELAY_MS = 80;

function isConstrainedNetwork(): boolean {
  const connection = (navigator as NavigatorWithConnection | undefined)?.connection;
  if (connection?.saveData) return true;
  if (connection?.effectiveType === 'slow-2g' || connection?.effectiveType === '2g') return true;
  return false;
}

/**
 * Skip speculative idle downloads on background tabs, Save-Data, or 2G links.
 * Explicit pointer/focus intent preloading bypasses this check.
 */
export function canAutoPreload(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (document.visibilityState === 'hidden') return false;
  return !isConstrainedNetwork();
}

function scheduleIdleStep(task: () => void, delayMs: number): () => void {
  if (typeof window.requestIdleCallback === 'function') {
    const handle = window.requestIdleCallback(task, { timeout: IDLE_TIMEOUT_MS });
    return () => {
      window.cancelIdleCallback?.(handle);
    };
  }
  const timer = window.setTimeout(task, delayMs);
  return () => {
    window.clearTimeout(timer);
  };
}

export function createModulePreloader<K extends string>(
  loaders: Record<K, ModuleLoader>
): ModulePreloader<K> {
  const loaded = new Set<K>();
  const inflight = new Map<K, Promise<LazyModule>>();

  const load = <T extends K>(key: T): Promise<LazyModule> => {
    const existing = inflight.get(key);
    if (existing) return existing;
    const task = loaders[key]().then(
      (mod) => {
        loaded.add(key);
        if (inflight.get(key) === task) inflight.delete(key);
        return mod;
      },
      (error) => {
        if (inflight.get(key) === task) inflight.delete(key);
        throw error;
      }
    );
    inflight.set(key, task);
    return task;
  };

  const preload = (key: K): Promise<void> => {
    if (loaded.has(key)) return Promise.resolve();
    return load(key).then(
      () => undefined,
      () => undefined
    );
  };

  const schedule = (keys: readonly K[]): (() => void) => {
    const queue = [...new Set(keys)].filter((key) => !loaded.has(key));
    if (!queue.length || typeof window === 'undefined' || typeof document === 'undefined' || isConstrainedNetwork()) {
      return () => undefined;
    }

    let cancelled = false;
    let cancelStep: (() => void) | null = null;
    let onWindowLoad: (() => void) | null = null;
    let onVisible: (() => void) | null = null;
    let index = 0;

    const runNext = (delayMs: number) => {
      if (cancelled || index >= queue.length) return;
      if (document.visibilityState === 'hidden') {
        if (!onVisible) {
          onVisible = () => {
            if (document.visibilityState !== 'hidden') {
              document.removeEventListener('visibilitychange', onVisible!);
              onVisible = null;
              if (!cancelled && !isConstrainedNetwork()) runNext(FALLBACK_DELAY_MS);
            }
          };
          document.addEventListener('visibilitychange', onVisible);
        }
        return;
      }
      cancelStep = scheduleIdleStep(() => {
        cancelStep = null;
        if (cancelled || !canAutoPreload()) return;
        const key = queue[index++];
        if (!key) return;
        if (loaded.has(key)) {
          runNext(STEP_FALLBACK_DELAY_MS);
          return;
        }
        void preload(key).finally(() => {
          if (!cancelled && index < queue.length) {
            runNext(STEP_FALLBACK_DELAY_MS);
          }
        });
      }, delayMs);
    };

    if (document.readyState === 'complete') {
      runNext(FALLBACK_DELAY_MS);
    } else {
      onWindowLoad = () => {
        onWindowLoad = null;
        if (!cancelled) runNext(FALLBACK_DELAY_MS);
      };
      window.addEventListener('load', onWindowLoad, { once: true });
    }

    return () => {
      cancelled = true;
      if (onWindowLoad) {
        window.removeEventListener('load', onWindowLoad);
        onWindowLoad = null;
      }
      if (onVisible) {
        document.removeEventListener('visibilitychange', onVisible);
        onVisible = null;
      }
      if (cancelStep) {
        cancelStep();
        cancelStep = null;
      }
    };
  };

  return {
    load,
    preload,
    schedule,
    isLoaded: (key) => loaded.has(key),
    reset: () => {
      loaded.clear();
      inflight.clear();
    },
  };
}

export const routeLoaders = {
  search: () => import('./pages/Search'),
  singleGame: () => import('./pages/SingleGame'),
  dailyChallenge: () => import('./pages/DailyChallenge'),
  multiRoom: () => import('./pages/MultiRoom'),
  stats: () => import('./pages/Stats'),
  leaderboard: () => import('./pages/Leaderboard'),
  entertainment: () => import('./pages/Entertainment'),
  locationMenu: () => import('./pages/LocationMenu'),
  locationGame: () => import('./pages/LocationGame'),
  locationMulti: () => import('./pages/LocationMulti'),
  locationHistory: () => import('./pages/LocationHistory'),
  locationSubmission: () => import('./pages/LocationSubmission'),
  timelineSort: () => import('./pages/TimelineSort'),
  csChain: () => import('./cs-chain/Page'),
  grid: () => import('./grid/GridPage'),
  cardLink: () => import('./pages/CardLink'),
  turtleSoupLobby: () => import('./pages/TurtleSoupLobby'),
  turtleSoupGame: () => import('./pages/TurtleSoupGame'),
  admin: () => import('./pages/Admin'),
} satisfies Record<string, ModuleLoader>;

export type RouteKey = keyof typeof routeLoaders;

export const routePreloader = createModulePreloader<RouteKey>(routeLoaders);

function normalizePathname(raw: string): string {
  const pathOnly = raw.split(/[?#]/, 1)[0] || '/';
  if (pathOnly.length > 1 && pathOnly.endsWith('/')) {
    return pathOnly.slice(0, -1);
  }
  return pathOnly;
}

export function matchRouteKey(to: string): RouteKey | null {
  if (!to.startsWith('/')) return null;
  const pathname = normalizePathname(to);
  switch (pathname) {
    case '/search':
      return 'search';
    case '/multi/room':
      return 'multiRoom';
    case '/stats':
      return 'stats';
    case '/leaderboard':
      return 'leaderboard';
    case '/entertainment':
      return 'entertainment';
    case '/entertainment/location':
      return 'locationMenu';
    case '/entertainment/location/random':
    case '/entertainment/location/daily':
      return 'locationGame';
    case '/entertainment/location/multi':
      return 'locationMulti';
    case '/entertainment/location/history':
      return 'locationHistory';
    case '/entertainment/location/submit':
      return 'locationSubmission';
    case '/entertainment/timeline-sort':
      return 'timelineSort';
    case '/entertainment/card-link':
      return 'cardLink';
    case '/turtle-soup':
      return 'turtleSoupLobby';
    default:
      break;
  }
  if (/^\/single\/[^/]+$/.test(pathname)) return 'singleGame';
  if (/^\/daily\/[^/]+$/.test(pathname)) return 'dailyChallenge';
  if (/^\/turtle-soup\/[^/]+$/.test(pathname)) return 'turtleSoupGame';
  if (/^\/entertainment\/cs-chain(?:\/[^/]+)?$/.test(pathname)) return 'csChain';
  if (/^\/entertainment\/grid(?:\/[^/]+)?$/.test(pathname)) return 'grid';
  if (pathname === '/admin' || pathname.startsWith('/admin/')) return 'admin';
  return null;
}

/**
 * Immediate next-level lazy routes reachable from the current pathname.
 * Keeps preloading strictly one navigation step ahead and excludes admin.
 */
export function getNextLevelRoutes(pathname: string): RouteKey[] {
  const normalized = normalizePathname(pathname);
  switch (normalized) {
    case '/':
      return ['entertainment', 'search', 'stats', 'leaderboard'];
    case '/single':
      return ['singleGame'];
    case '/daily':
      return ['dailyChallenge', 'timelineSort', 'grid'];
    case '/multi':
      return ['multiRoom'];
    case '/entertainment':
      return ['timelineSort', 'locationMenu', 'turtleSoupLobby', 'cardLink', 'csChain', 'grid'];
    case '/entertainment/location':
      return ['locationGame', 'locationMulti'];
    case '/turtle-soup':
      return ['turtleSoupGame'];
    case '/entertainment/location/random':
    case '/entertainment/location/daily':
    case '/entertainment/location/multi':
      return ['locationMenu', 'stats'];
    case '/entertainment/location/submit':
      return ['locationMenu', 'stats', 'leaderboard'];
    case '/entertainment/timeline-sort':
    case '/entertainment/card-link':
      return ['stats', 'entertainment'];
    default:
      break;
  }
  if (/^\/turtle-soup\/[^/]+$/.test(normalized)) return ['turtleSoupLobby', 'stats', 'leaderboard'];
  if (/^\/entertainment\/cs-chain(?:\/[^/]+)?$/.test(normalized)) return ['stats', 'entertainment'];
  if (/^\/entertainment\/grid(?:\/[^/]+)?$/.test(normalized)) return ['stats', 'entertainment'];
  return [];
}

export function loadRouteModule<K extends RouteKey>(key: K) {
  return routePreloader.load(key) as ReturnType<(typeof routeLoaders)[K]>;
}

export function preloadRoute(key: RouteKey): Promise<void> {
  return routePreloader.preload(key);
}

export function preloadPath(to: string): Promise<void> {
  const key = matchRouteKey(to);
  return key ? preloadRoute(key) : Promise.resolve();
}

export function scheduleRoutePreload(keys: readonly RouteKey[]): () => void {
  return routePreloader.schedule(keys);
}

export function preloadIntentProps(target: RouteKey | `/${string}`) {
  const trigger = () => {
    if (target.startsWith('/')) void preloadPath(target);
    else void preloadRoute(target as RouteKey);
  };
  return {
    onMouseEnter: trigger,
    onFocus: trigger,
    onTouchStart: trigger,
  };
}
