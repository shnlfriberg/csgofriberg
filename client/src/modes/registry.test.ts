import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GAME_IDS, type PresenceModes } from '@friberg/shared-core';
import {
  GAME_MODES,
  MODE_ROUTE_LOADERS,
  computePresenceTotals,
  getDailyEntries,
  getEntertainmentModes,
  getLeaderboardTabs,
  getModeById,
  getPresenceFamilies,
  getRoomKernelMode,
  getStatsTabModes,
} from './registry';
import { roomKernelTranslations } from '../i18n/roomKernel';
import GameRules from '../components/GameRules';
import i18n from '../i18n';
import { renderWithProviders } from '../../test/render';

describe('frontend mode registry', () => {
  it('registers every game mode uniquely and resolves via getModeById', () => {
    const ids = GAME_MODES.map((mode) => mode.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(getModeById(id)?.id).toBe(id);
    }
  });

  it('covers every GameId in roomKernelTranslations (zh/en/ja) and roomKernel registry', () => {
    for (const gameId of GAME_IDS) {
      const descriptor = getRoomKernelMode(gameId);
      expect(descriptor, `missing roomKernel descriptor for ${gameId}`).toBeDefined();
      expect(descriptor!.gameId).toBe(gameId);
      expect(descriptor!.path.startsWith('/')).toBe(true);

      for (const lang of ['zh', 'en', 'ja'] as const) {
        const label = (roomKernelTranslations[lang].games as Record<string, string>)[gameId];
        expect(label, `missing roomKernelTranslations.${lang}.games['${gameId}']`).toBeTruthy();
      }
    }
    expect(getRoomKernelMode('cs-chain')?.canLeaveWhenPlaying).toBe(false);
    expect(getRoomKernelMode('timeline-sort')?.canLeaveWhenPlaying).toBe(true);
  });

  it('accounts for every PresenceModes key with zero omissions or duplicates', () => {
    // Exhaustive map checked by TypeScript against @friberg/shared-core PresenceModes.
    const allPresenceModes: PresenceModes = {
      classicSingle: 1,
      classicDaily: 2,
      turtleSoup: 3,
      classicRooms: 4,
      relayRooms: 5,
      relay2v2Rooms: 6,
      locationDaily: 7,
      locationRandom: 8,
      locationRooms: 9,
      timelinePractice: 10,
      timelineDaily: 11,
      timelineFriend: 12,
      gridPractice: 13,
      gridDaily: 14,
      chainSolo: 15,
      chainRooms: 16,
      cardSingle: 17,
      cardDaily: 18,
      cardFriend: 19,
      cardRanked: 20,
    };

    const allKeys = Object.keys(allPresenceModes) as Array<keyof PresenceModes>;
    const families = getPresenceFamilies();

    const itemKeys = families.flatMap((family) => family.items.map((item) => item.key));
    const bucketKeys = families.flatMap((family) => [
      ...family.singleKeys,
      ...family.dailyKeys,
      ...family.roomKeys,
    ]);

    expect(new Set(itemKeys).size).toBe(itemKeys.length);
    expect(new Set(bucketKeys).size).toBe(bucketKeys.length);
    expect([...itemKeys].sort()).toEqual([...allKeys].sort());
    expect([...bucketKeys].sort()).toEqual([...allKeys].sort());

    const totals = computePresenceTotals(allPresenceModes);
    const expectedTotal = allKeys.reduce((sum, key) => sum + allPresenceModes[key], 0);
    const expectedRooms =
      allPresenceModes.classicRooms +
      allPresenceModes.relayRooms +
      allPresenceModes.relay2v2Rooms +
      allPresenceModes.locationRooms +
      allPresenceModes.timelineFriend +
      allPresenceModes.chainRooms +
      allPresenceModes.cardFriend +
      allPresenceModes.cardRanked;
    const expectedDaily =
      allPresenceModes.classicDaily +
      allPresenceModes.locationDaily +
      allPresenceModes.timelineDaily +
      allPresenceModes.gridDaily +
      allPresenceModes.cardDaily;

    expect(totals.rooms).toBe(expectedRooms);
    expect(totals.daily).toBe(expectedDaily);
    expect(totals.singles).toBe(expectedTotal - expectedRooms);
    expect(totals.total).toBe(expectedTotal);
  });

  it('keeps route loaders, entertainment cards, daily entries, stats tabs, and leaderboard tabs consistent', () => {
    const registeredRouteKeys = GAME_MODES.flatMap((mode) => mode.routeKeys);
    const loaderKeys = Object.keys(MODE_ROUTE_LOADERS);
    expect([...registeredRouteKeys].sort()).toEqual([...loaderKeys].sort());

    expect(getEntertainmentModes().map((mode) => mode.id)).toEqual([
      'timeline-sort',
      'location',
      'turtle-soup',
      'card-link',
      'cs-chain',
      'grid',
    ]);
    expect(getDailyEntries().map((entry) => entry.routeKey)).toEqual(['timelineSort', 'grid']);
    expect(getStatsTabModes().map((mode) => mode.statsTab.variant)).toEqual([
      'classic',
      'turtle-soup',
      'location',
      'card-link',
      'timeline-sort',
      'grid',
      'cs-chain',
    ]);
    expect(getLeaderboardTabs().map((tab) => tab.mode)).toEqual([
      'single',
      'multi',
      'turtle-soup',
      'location-contributions',
      'timeline-sort',
    ]);
  });

  it('supports cs-chain variant in GameRules so ChainRulesContent is reachable', async () => {
    await i18n.changeLanguage('zh');
    const user = userEvent.setup();
    renderWithProviders(createElement(GameRules, { variant: 'cs-chain' }));

    await user.click(screen.getByRole('button', { name: '游戏规则' }));
    const dialog = await screen.findByRole('dialog', { name: 'CS 接龙 · 游戏规则' });
    expect(within(dialog).getByRole('article', { name: 'CS 接龙' })).toBeInTheDocument();
    expect(within(dialog).getByText(/120 秒，5 颗心/)).toBeInTheDocument();
  });
});
