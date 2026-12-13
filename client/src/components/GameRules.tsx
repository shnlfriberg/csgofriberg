import { lazy, Suspense, useCallback, useRef, useState } from 'react';
import { BookOpen } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ensureI18nBundles } from '../i18n/lazyBundles';
import { GAME_MODES } from '../modes/registry';

export type GameRulesVariant = 'all' | 'turtle-soup' | 'location' | 'card-link' | 'timeline-sort' | 'grid' | 'cs-chain';

export interface GameRulesProps {
  variant?: GameRulesVariant;
}

const loadGameRulesDialog = () => import('./GameRulesDialog');
const LazyGameRulesDialog = lazy(loadGameRulesDialog);

const EVENT_PREFIX: Record<GameRulesVariant, string> = {
  all: 'home',
  grid: 'grid',
  'turtle-soup': 'soup',
  location: 'location',
  'card-link': 'card',
  'timeline-sort': 'timeline',
  'cs-chain': 'chain',
};

function rulesBundlesFor(variant: GameRulesVariant) {
  if (variant === 'all') {
    return [...new Set(GAME_MODES.flatMap((mode) => mode.i18nBundles ?? []))];
  }
  return GAME_MODES.find((mode) => mode.id === variant)?.i18nBundles ?? [];
}

export default function GameRules({ variant = 'all' }: GameRulesProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const preloadRules = useCallback(() => {
    void loadGameRulesDialog();
    const bundles = rulesBundlesFor(variant);
    if (bundles.length) void ensureI18nBundles(...bundles);
    if (variant === 'all' || variant === 'card-link') {
      void import('../../../games/card-link/client/components/CardLinkRules');
    }
  }, [variant]);

  const closeRules = useCallback(() => {
    setOpen(false);
    requestAnimationFrame(() => triggerRef.current?.focus());
  }, []);

  const triggerLabelKey =
    variant === 'turtle-soup'
      ? 'soup.rules'
      : variant === 'location'
        ? 'location.rulesTrigger'
        : variant === 'timeline-sort'
          ? 'timeline.rulesTitle'
          : variant === 'card-link'
            ? 'card.rules'
            : 'rules.trigger';

  return (
    <>
      <button
        ref={triggerRef}
        className="game-rules-trigger"
        type="button"
        aria-haspopup="dialog"
        onMouseEnter={preloadRules}
        onFocus={preloadRules}
        onPointerDown={preloadRules}
        onClick={() => setOpen(true)}
        data-umami-event={`${EVENT_PREFIX[variant]}-rules-open`}
      >
        <BookOpen size={14} aria-hidden="true" />
        {t(triggerLabelKey)}
      </button>

      {open && (
        <Suspense fallback={null}>
          <LazyGameRulesDialog variant={variant} onClose={closeRules} />
        </Suspense>
      )}
    </>
  );
}
