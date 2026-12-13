import i18n, { supportedLanguages, type AppLanguage } from './index';

export type I18nBundleId =
  | 'location'
  | 'card'
  | 'timeline'
  | 'chain'
  | 'grid'
  | 'soup'
  | 'adminUi';

export const ALL_I18N_BUNDLES: readonly I18nBundleId[] = [
  'location',
  'card',
  'timeline',
  'chain',
  'grid',
  'soup',
  'adminUi',
];

type LocalizedBundle = Record<AppLanguage, Record<string, unknown>>;

const BUNDLE_LOADERS: Record<I18nBundleId, () => Promise<LocalizedBundle>> = {
  location: () => import('../../../games/location/client/i18n/location').then((m) => m.locationTranslations as LocalizedBundle),
  card: () => import('../../../games/card-link/client/messages').then((m) => m.cardTranslations as LocalizedBundle),
  timeline: () => import('../../../games/timeline-sort/client/messages').then((m) => m.timelineMessages as LocalizedBundle),
  chain: () => import('../../../games/cs-chain/client/messages').then((m) => m.chainMessages as LocalizedBundle),
  grid: () => import('../../../games/grid/client/messages').then((m) => m.gridMessages as LocalizedBundle),
  soup: () => import('../../../games/turtle-soup/client/i18n/turtleSoup').then((m) => m.turtleSoupTranslations as LocalizedBundle),
  adminUi: () =>
    Promise.all([import('./adminUi'), import('./admin')]).then(([ui, admin]) => ({
      zh: { ...ui.adminUiTranslations.zh, __admin: admin.adminTranslations.zh },
      en: { ...ui.adminUiTranslations.en, __admin: admin.adminTranslations.en },
      ja: { ...ui.adminUiTranslations.ja, __admin: admin.adminTranslations.ja },
    })),
};

const loaded = new Set<I18nBundleId>();
const inFlight = new Map<I18nBundleId, Promise<void>>();

function loadSingleBundle(id: I18nBundleId): Promise<void> {
  if (loaded.has(id)) return Promise.resolve();
  const existing = inFlight.get(id);
  if (existing) return existing;

  const task = BUNDLE_LOADERS[id]()
    .then((dict) => {
      for (const lang of supportedLanguages) {
        const entry = dict[lang];
        if (id === 'adminUi' && entry && '__admin' in entry) {
          const { __admin, ...adminUiDict } = entry;
          i18n.addResourceBundle(lang, 'translation', { adminUi: adminUiDict, admin: __admin }, true, true);
        } else {
          i18n.addResourceBundle(lang, 'translation', { [id]: entry }, true, true);
        }
      }
      loaded.add(id);
    })
    .finally(() => {
      if (inFlight.get(id) === task) {
        inFlight.delete(id);
      }
    });

  inFlight.set(id, task);
  return task;
}

export function ensureI18nBundles(...ids: I18nBundleId[]): Promise<void> {
  const pending = [...new Set(ids)].filter((id) => !loaded.has(id));
  if (!pending.length) return Promise.resolve();
  return Promise.all(pending.map(loadSingleBundle)).then(() => undefined);
}

export function preloadAllI18nBundles(): Promise<void> {
  return ensureI18nBundles(...ALL_I18N_BUNDLES);
}

export function hasLoadedI18nBundle(id: I18nBundleId): boolean {
  return loaded.has(id);
}
