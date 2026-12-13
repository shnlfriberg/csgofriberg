import { describe, expect, it, vi } from 'vitest';
import { resources } from '../../src/i18n/resources';
import {
  ALL_I18N_BUNDLES,
  ensureI18nBundles,
  hasLoadedI18nBundle,
} from '../../src/i18n/lazyBundles';
import i18n, { supportedLanguages } from '../../src/i18n';

describe('lazy i18n bundles', () => {
  it('omits bulky mode/admin translations from static resources while retaining core entry and tab stubs', () => {
    for (const lang of supportedLanguages) {
      const translation = resources[lang].translation as Record<string, Record<string, unknown> | undefined>;

      // Bulky mode-only and admin keys must NOT be statically bundled in resources.ts
      expect(translation.adminUi).toBeUndefined();
      expect(translation.admin?.title).toBeTruthy();
      expect(translation.admin?.searchPlayers).toBeUndefined();
      expect(translation.location?.batchCapture).toBeUndefined();
      expect(translation.location?.mergeTitle).toBeUndefined();
      expect(translation.card?.homeRules).toBeUndefined();
      expect(translation.card?.careerView).toBeUndefined();
      expect(translation.timeline?.events).toBeUndefined();
      expect(translation.timeline?.rulesTitle).toBeUndefined();
      expect(translation.chain?.multiRule).toBeUndefined();
      expect(translation.grid?.practiceRules).toBeUndefined();
      expect(translation.soup?.rulesText).toBeUndefined();

      // Core Home, Entertainment, DailyLobby, StatsModeTabs, Leaderboard, OccupiedRoomDialog,
      // PlayerStatsSummary, and global error keys MUST be statically available
      expect(translation.location?.entertainment).toBeTruthy();
      expect(translation.location?.entertainmentDescription).toBeTruthy();
      expect(translation.location?.entertainmentHeroSubtitle).toBeTruthy();
      expect(translation.location?.title).toBeTruthy();
      expect(translation.location?.contributorBoard).toBeTruthy();
      expect(translation.timeline?.title).toBeTruthy();
      expect(translation.timeline?.daily).toBeTruthy();
      expect(translation.card?.title).toBeTruthy();
      expect(translation.chain?.title).toBeTruthy();
      expect(translation.chain?.running).toBeTruthy();
      expect(translation.grid?.title).toBeTruthy();
      expect(translation.grid?.daily).toBeTruthy();
      expect(translation.soup?.title).toBeTruthy();
      expect(translation.soup?.shortTitle).toBeTruthy();
      expect(translation.soup?.classic).toBeTruthy();
      expect(translation.errors?.SOUP_ATTEMPT_LIMIT).toBeTruthy();
      expect(translation.errors?.CARD_ALREADY_PLAYING).toBeTruthy();
    }
  });

  it('loads all 7 lazy bundles cleanly across zh/en/ja and is idempotent', async () => {
    await ensureI18nBundles('location', 'card', 'timeline', 'chain', 'grid', 'soup', 'adminUi');
    for (const id of ALL_I18N_BUNDLES) {
      expect(hasLoadedI18nBundle(id)).toBe(true);
    }

    // Calling again is a fast no-op and keeps translations intact
    await ensureI18nBundles('location', 'card', 'timeline', 'chain', 'grid', 'soup', 'adminUi');

    for (const lang of supportedLanguages) {
      const t = i18n.getFixedT(lang);
      expect(t('location.entertainment')).not.toBe('location.entertainment');
      expect(t('location.batchCapture')).not.toBe('location.batchCapture');
      expect(t('card.title')).not.toBe('card.title');
      expect(t('card.homeRules.objective')).not.toBe('card.homeRules.objective');
      expect(t('timeline.title')).not.toBe('timeline.title');
      expect(t('timeline.events.search')).not.toBe('timeline.events.search');
      expect(t('chain.title')).not.toBe('chain.title');
      expect(t('chain.multiRule')).not.toBe('chain.multiRule');
      expect(t('grid.title')).not.toBe('grid.title');
      expect(t('grid.practiceRules')).not.toBe('grid.practiceRules');
      expect(t('soup.title')).not.toBe('soup.title');
      expect(t('soup.rulesText')).not.toBe('soup.rulesText');
      expect(t('adminUi.navLabel')).not.toBe('adminUi.navLabel');
      expect(t('adminUi.familyClassic')).not.toBe('adminUi.familyClassic');
      expect(t('admin.searchPlayers')).not.toBe('admin.searchPlayers');
    }
  });

  it('starts unloaded in a fresh module graph and merges bundles on demand', async () => {
    vi.resetModules();
    const [{ default: freshI18n }, freshLazy] = await Promise.all([
      import('../../src/i18n'),
      import('../../src/i18n/lazyBundles'),
    ]);

    for (const id of freshLazy.ALL_I18N_BUNDLES) {
      expect(freshLazy.hasLoadedI18nBundle(id)).toBe(false);
    }
    expect(freshI18n.exists('location.entertainment', { lng: 'zh' })).toBe(true);
    expect(freshI18n.exists('location.batchCapture', { lng: 'zh' })).toBe(false);
    expect(freshI18n.exists('adminUi.navLabel', { lng: 'en' })).toBe(false);

    for (const lang of supportedLanguages) {
      expect(freshI18n.exists('common.exitGame', { lng: lang })).toBe(true);
      expect(freshI18n.exists('common.retry', { lng: lang })).toBe(true);
    }

    // Concurrent calls for overlapping bundles deduplicate cleanly
    await Promise.all([
      freshLazy.ensureI18nBundles('location', 'adminUi'),
      freshLazy.ensureI18nBundles('location', 'card'),
    ]);

    expect(freshLazy.hasLoadedI18nBundle('location')).toBe(true);
    expect(freshLazy.hasLoadedI18nBundle('adminUi')).toBe(true);
    expect(freshLazy.hasLoadedI18nBundle('card')).toBe(true);
    expect(freshLazy.hasLoadedI18nBundle('grid')).toBe(false);
    expect(freshLazy.hasLoadedI18nBundle('timeline')).toBe(false);
    expect(freshLazy.hasLoadedI18nBundle('soup')).toBe(false);

    const { MODE_ROUTE_LOADERS } = await import('../../src/modes/registry');
    await MODE_ROUTE_LOADERS.csChain();
    expect(freshLazy.hasLoadedI18nBundle('grid')).toBe(false);
    await MODE_ROUTE_LOADERS.grid();
    expect(freshLazy.hasLoadedI18nBundle('timeline')).toBe(false);
    for (const lang of supportedLanguages) {
      expect(freshI18n.exists('location.batchCapture', { lng: lang })).toBe(true);
      expect(freshI18n.exists('location.entertainment', { lng: lang })).toBe(true);
      expect(freshI18n.exists('adminUi.navLabel', { lng: lang })).toBe(true);
      expect(freshI18n.exists('card.homeRules.objective', { lng: lang })).toBe(true);

      expect(freshI18n.exists('chain.multiRule', { lng: lang })).toBe(true);
      expect(freshI18n.exists('grid.practiceRules', { lng: lang })).toBe(true);
    }
  });

  it('has zero key drift and no empty leaf strings across zh, en and ja for all static and lazy bundles', async () => {
    await ensureI18nBundles(...ALL_I18N_BUNDLES);

    const collectLeaves = (node: unknown, prefix = ''): Map<string, string> => {
      const out = new Map<string, string>();
      if (node && typeof node === 'object' && !Array.isArray(node)) {
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          const path = prefix ? `${prefix}.${k}` : k;
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            for (const [ck, cv] of collectLeaves(v, path)) out.set(ck, cv);
          } else {
            out.set(path, typeof v === 'string' ? v : '');
          }
        }
      }
      return out;
    };

    const byLang = Object.fromEntries(
      supportedLanguages.map((lang) => [lang, collectLeaves(i18n.getResourceBundle(lang, 'translation'))])
    ) as Record<(typeof supportedLanguages)[number], Map<string, string>>;

    const zhKeys = [...byLang.zh.keys()].sort();
    expect(zhKeys.length).toBeGreaterThan(500);

    for (const lang of supportedLanguages) {
      const keys = [...byLang[lang].keys()].sort();
      expect(keys, `key mismatch between zh and ${lang}`).toEqual(zhKeys);

      const emptyKeys = keys.filter((k) => !byLang[lang].get(k)?.trim());
      expect(emptyKeys, `empty translation values in ${lang}`).toEqual([]);

      expect(byLang[lang].get('location.loadFailed')).toBeTruthy();
      expect(byLang[lang].get('location.captureQueueLimit')).toBeTruthy();
    }
  });
});
