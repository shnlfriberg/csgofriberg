import type { ComponentType } from 'react';
import { ensureI18nBundles, type I18nBundleId } from '../i18n/lazyBundles';
import type { LazyComponentLoader, PresenceItemDescriptor, PresenceModeKey } from './registry';

export function withI18n<T extends ComponentType<any>>(
  bundles: readonly I18nBundleId[],
  loader: LazyComponentLoader<T>
): LazyComponentLoader<T> {
  return () => Promise.all([loader(), ensureI18nBundles(...bundles)]).then(([mod]) => mod);
}

export const presenceItems = (keys: readonly PresenceModeKey[]): readonly PresenceItemDescriptor[] =>
  keys.map((key) => ({ key, labelKey: `presence.${key}` }));
