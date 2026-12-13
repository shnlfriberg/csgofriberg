import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MenuCard from '../src/components/MenuCard';
import * as routePreloadModule from '../src/routePreload';
import {
  canAutoPreload,
  createModulePreloader,
  getNextLevelRoutes,
  matchRouteKey,
  routePreloader,
} from '../src/routePreload';
import { RoutePreloader } from '../src/router';

function setConnection(value: { saveData?: boolean; effectiveType?: string } | undefined) {
  Object.defineProperty(navigator, 'connection', {
    configurable: true,
    value,
  });
}

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
}

describe('routePreload', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    routePreloader.reset();
    setConnection(undefined);
    setVisibility('visible');
    Object.defineProperty(document, 'readyState', {
      configurable: true,
      value: 'complete',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setConnection(undefined);
    setVisibility('visible');
  });

  describe('matchRouteKey', () => {
    it('maps lazy routes including params, query strings, and trailing slashes', () => {
      expect(matchRouteKey('/login')).toBe('login');
      expect(matchRouteKey('/email-verify')).toBe('emailVerify');
      expect(matchRouteKey('/password-reset')).toBe('passwordReset');
      expect(matchRouteKey('/single')).toBe('singleLobby');
      expect(matchRouteKey('/daily')).toBe('dailyLobby');
      expect(matchRouteKey('/multi')).toBe('multiLobby');
      expect(matchRouteKey('/announcement')).toBe('announcements');
      expect(matchRouteKey('/search')).toBe('search');
      expect(matchRouteKey('/single/normal')).toBe('singleGame');
      expect(matchRouteKey('/daily/hard/')).toBe('dailyChallenge');
      expect(matchRouteKey('/multi/room')).toBe('multiRoom');
      expect(matchRouteKey('/stats?variant=grid')).toBe('stats');
      expect(matchRouteKey('/leaderboard?mode=turtle-soup')).toBe('leaderboard');
      expect(matchRouteKey('/entertainment')).toBe('entertainment');
      expect(matchRouteKey('/entertainment/location')).toBe('locationMenu');
      expect(matchRouteKey('/entertainment/location/daily')).toBe('locationGame');
      expect(matchRouteKey('/entertainment/location/random')).toBe('locationGame');
      expect(matchRouteKey('/entertainment/location/multi')).toBe('locationMulti');
      expect(matchRouteKey('/entertainment/location/submit')).toBe('locationSubmission');
      expect(matchRouteKey('/entertainment/timeline-sort?scene=daily')).toBe('timelineSort');
      expect(matchRouteKey('/entertainment/cs-chain')).toBe('csChain');
      expect(matchRouteKey('/entertainment/cs-chain/solo')).toBe('csChain');
      expect(matchRouteKey('/entertainment/grid/daily')).toBe('grid');
      expect(matchRouteKey('/entertainment/card-link')).toBe('cardLink');
      expect(matchRouteKey('/turtle-soup')).toBe('turtleSoupLobby');
      expect(matchRouteKey('/turtle-soup/beginner')).toBe('turtleSoupGame');
      expect(matchRouteKey('/admin')).toBe('admin');
      expect(matchRouteKey('/admin/timeline-sort/facts')).toBe('admin');
    });

    it('returns null for statically bundled routes and external urls', () => {
      expect(matchRouteKey('/')).toBeNull();
      expect(matchRouteKey('https://example.com/search')).toBeNull();
    });
  });

  describe('getNextLevelRoutes', () => {
    it('returns immediate next-level lazy routes for hub and lobby pages without admin', () => {
      expect(getNextLevelRoutes('/')).toEqual([
        'dailyLobby',
        'singleLobby',
        'multiLobby',
        'entertainment',
        'search',
        'stats',
        'leaderboard',
      ]);
      expect(getNextLevelRoutes('/')).not.toContain('admin');
      expect(getNextLevelRoutes('/single')).toEqual(['singleGame']);
      expect(getNextLevelRoutes('/daily')).toEqual(['dailyChallenge', 'timelineSort', 'grid']);
      expect(getNextLevelRoutes('/multi')).toEqual(['multiRoom']);
      expect(getNextLevelRoutes('/entertainment')).toEqual([
        'timelineSort',
        'locationMenu',
        'turtleSoupLobby',
        'cardLink',
        'csChain',
        'grid',
      ]);
      expect(getNextLevelRoutes('/entertainment/location')).toEqual(['locationGame', 'locationMulti']);
      expect(getNextLevelRoutes('/turtle-soup')).toEqual(['turtleSoupGame']);
    });

    it('returns secondary navigation targets from game pages and empty list for leaf pages', () => {
      expect(getNextLevelRoutes('/entertainment/location/daily')).toEqual(['locationMenu', 'stats']);
      expect(getNextLevelRoutes('/turtle-soup/normal')).toEqual(['turtleSoupLobby', 'stats', 'leaderboard']);
      expect(getNextLevelRoutes('/entertainment/grid/practice')).toEqual(['stats', 'entertainment']);
      expect(getNextLevelRoutes('/stats')).toEqual([]);
      expect(getNextLevelRoutes('/admin/users')).toEqual([]);
    });
  });

  describe('createModulePreloader', () => {
    it('deduplicates concurrent loads and skips already-loaded modules on preload', async () => {
      let resolveFirst!: (value: { default: () => null }) => void;
      const firstLoader = vi.fn(
        () => new Promise<{ default: () => null }>((resolve) => {
          resolveFirst = resolve;
        })
      );
      const preloader = createModulePreloader({ a: firstLoader });

      const p1 = preloader.preload('a');
      const p2 = preloader.load('a');
      expect(firstLoader).toHaveBeenCalledTimes(1);

      resolveFirst({ default: () => null });
      await Promise.all([p1, p2]);
      expect(preloader.isLoaded('a')).toBe(true);

      await preloader.preload('a');
      expect(firstLoader).toHaveBeenCalledTimes(1);
    });

    it('swallows speculative preload failures so a later attempt can retry, while load propagates errors', async () => {
      const loader = vi.fn()
        .mockRejectedValueOnce(new Error('network blip'))
        .mockResolvedValueOnce({ default: () => null });
      const preloader = createModulePreloader({ a: loader });

      await expect(preloader.preload('a')).resolves.toBeUndefined();
      expect(preloader.isLoaded('a')).toBe(false);

      await expect(preloader.load('a')).resolves.toEqual({ default: expect.any(Function) });
      expect(preloader.isLoaded('a')).toBe(true);
      expect(loader).toHaveBeenCalledTimes(2);

      const failing = createModulePreloader({
        bad: vi.fn().mockRejectedValue(new Error('chunk missing')),
      });
      await expect(failing.load('bad')).rejects.toThrow('chunk missing');
    });

    it('preloads queued keys sequentially and stops when cancelled', async () => {
      const a = vi.fn().mockResolvedValue({ default: () => null });
      const b = vi.fn().mockResolvedValue({ default: () => null });
      const c = vi.fn().mockResolvedValue({ default: () => null });
      const preloader = createModulePreloader({ a, b, c });

      const cancel = preloader.schedule(['a', 'b', 'c']);
      expect(a).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(300);
      expect(a).toHaveBeenCalledTimes(1);
      expect(b).not.toHaveBeenCalled();

      cancel();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(b).not.toHaveBeenCalled();
      expect(c).not.toHaveBeenCalled();
    });

    it('skips automatic preloading under Save-Data or 2G connections', () => {
      setConnection({ saveData: true });
      expect(canAutoPreload()).toBe(false);

      setConnection({ effectiveType: '2g' });
      expect(canAutoPreload()).toBe(false);

      const a = vi.fn().mockResolvedValue({ default: () => null });
      const preloader = createModulePreloader({ a });
      preloader.schedule(['a']);
      vi.advanceTimersByTime(1_000);
      expect(a).not.toHaveBeenCalled();
    });

    it('waits until a hidden tab becomes visible before auto-preloading', async () => {
      setVisibility('hidden');
      const a = vi.fn().mockResolvedValue({ default: () => null });
      const preloader = createModulePreloader({ a });

      const cancel = preloader.schedule(['a']);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(a).not.toHaveBeenCalled();

      setVisibility('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(300);
      expect(a).toHaveBeenCalledTimes(1);
      cancel();
    });
  });

  describe('RoutePreloader and MenuCard integration', () => {
    it('schedules next-level routes for the active location and cancels on unmount', () => {
      const cancel = vi.fn();
      const scheduleSpy = vi.spyOn(routePreloadModule, 'scheduleRoutePreload').mockReturnValue(cancel);

      const { unmount } = render(
        <MemoryRouter initialEntries={['/entertainment']}>
          <RoutePreloader />
        </MemoryRouter>
      );

      expect(scheduleSpy).toHaveBeenCalledWith([
        'timelineSort',
        'locationMenu',
        'turtleSoupLobby',
        'cardLink',
        'csChain',
        'grid',
      ]);

      unmount();
      expect(cancel).toHaveBeenCalledTimes(1);
    });

    it('triggers intent preloading when hovering, focusing, or touching a MenuCard', () => {
      const preloadSpy = vi.spyOn(routePreloadModule, 'preloadPath').mockResolvedValue();

      render(
        <MemoryRouter>
          <MenuCard
            to="/entertainment"
            icon={<span />}
            label="娱乐模式"
            description="小游戏"
            color="#ba95ed"
          />
        </MemoryRouter>
      );

      const link = screen.getByRole('link', { name: /娱乐模式/ });
      fireEvent.mouseEnter(link);
      fireEvent.focus(link);
      fireEvent.touchStart(link);

      expect(preloadSpy).toHaveBeenCalledTimes(3);
      expect(preloadSpy).toHaveBeenCalledWith('/entertainment');
    });
  });
});
