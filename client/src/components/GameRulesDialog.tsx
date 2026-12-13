import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  Eye,
  Flag,
  Grid3X3,
  ListOrdered,
  MapPinned,
  Soup,
  Target,
  Users,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ensureI18nBundles, hasLoadedI18nBundle, type I18nBundleId } from '../i18n/lazyBundles';
import { GAME_MODES, type ModeId } from '../modes/registry';
import { lockBodyScroll } from '../utils/scrollLock';
import ModalPortal from './ModalPortal';
import type { GameRulesVariant } from './GameRules';

const SOUP_MAX_ATTEMPTS = 24;
const TIMELINE_HANDS = [5, 7] as const;
const TIMELINE_MODES = ['easy', 'normal', 'hard', 'historian'] as const;

type TimelineMode = (typeof TIMELINE_MODES)[number];
type TimelineHand = (typeof TIMELINE_HANDS)[number];

const timelineModeLabel = (mode: TimelineMode) => `timeline.${mode}` as const;
const timelineModeRuleLabel = (mode: TimelineMode, hand: TimelineHand) =>
  hand === 7 ? (`timeline.rule_7_${mode}` as const) : (`timeline.rule_${mode}` as const);

export const loadCardLinkRules = () =>
  Promise.all([import('../../../games/card-link/client/components/CardLinkRules'), ensureI18nBundles('card')]).then(([mod]) => mod);

const LazyCardLinkRulesContent = lazy(loadCardLinkRules);

function bundlesForMode(id: ModeId): readonly I18nBundleId[] {
  const mode = GAME_MODES.find((entry) => entry.id === id);
  return mode?.i18nBundles ?? [];
}

const ALL_RULE_BUNDLES: readonly I18nBundleId[] = [
  ...new Set(GAME_MODES.flatMap((mode) => mode.i18nBundles ?? [])),
];

export function getRulesBundles(variant: GameRulesVariant): readonly I18nBundleId[] {
  if (variant === 'all') return ALL_RULE_BUNDLES;
  return bundlesForMode(variant);
}

const REGIONS = ['europe', 'cis', 'asia', 'oceania', 'northAmerica', 'southAmerica', 'africaIsrael'] as const;

const EVENT_PREFIX: Record<GameRulesVariant, string> = {
  all: 'home',
  grid: 'grid',
  'turtle-soup': 'soup',
  location: 'location',
  'card-link': 'card',
  'timeline-sort': 'timeline',
  'cs-chain': 'chain',
};

function SoupRulesContent() {
  const { t } = useTranslation();
  return (
    <article className="rule-panel rule-panel-main rule-panel-soup" aria-label={t('soup.title')}>
      <div className="rule-panel-title">
        <span aria-hidden="true"><Soup size={20} /></span>
        <h3>{t('soup.title')}</h3>
      </div>
      <p>{t('soup.rulesText')}</p>
    </article>
  );
}

function LocationRulesContent() {
  const { t } = useTranslation();
  return (
    <article className="rule-panel rule-panel-main rule-panel-location" aria-label={t('location.rulesTitle')}>
      <div className="rule-panel-title">
        <span aria-hidden="true"><MapPinned size={20} /></span>
        <div><small>05</small><h3>{t('location.rulesTitle')}</h3></div>
      </div>
      <p>{t('location.rulesObjective')}</p>
      <div className="rule-field-grid">
        <div><strong>{t('location.rulesFlowTitle')}</strong><span>{t('location.rulesFlow')}</span></div>
        <div><strong>{t('location.rulesScoreTitle')}</strong><span>{t('location.rulesScore')}</span></div>
        <div><strong>{t('location.rulesModesTitle')}</strong><span>{t('location.rulesModes')}</span></div>
        <div><strong>{t('location.rulesDifficultyTitle')}</strong><span>{t('location.rulesDifficulty')}</span></div>
      </div>
    </article>
  );
}

function ChainRulesContent() {
  const { t } = useTranslation();
  return (
    <article className="rule-panel" aria-label={t('chain.title')}>
      <h3>{t('chain.title')}</h3>
      <p>{t('chain.soloRule')}</p>
      <p>{t('chain.multiRule')}</p>
      <p>{t('chain.teamRule')}</p>
    </article>
  );
}

function GridRulesContent() {
  const { t } = useTranslation();
  return (
    <article className="rule-panel rule-panel-main" aria-label={t('grid.title')}>
      <div className="rule-panel-title"><span aria-hidden="true"><Grid3X3 size={20} /></span><h3>{t('grid.title')}</h3></div>
      <p>{t('grid.rules')}</p>
      <div className="rule-field-grid">
        <div><strong>{t('grid.practice')}</strong><span>{t('grid.practiceRules')}</span></div>
        <div><strong>{t('grid.daily')}</strong><span>{t('grid.dailyRules')}</span></div>
        <div><strong>{t('game.restart')}</strong><span>{t('grid.restartPractice')}</span></div>
        <div><strong>{t('grid.giveup')}</strong><span>{t('grid.sure')}</span></div>
      </div>
    </article>
  );
}

function TimelineRulesContent() {
  const { t } = useTranslation();
  return (
    <article className="rule-panel rule-panel-main" aria-label={t('timeline.title')}>
      <div className="rule-panel-title">
        <span aria-hidden="true"><ListOrdered size={20} /></span>
        <h3>{t('timeline.title')}</h3>
      </div>
      <p>{t('timeline.intro')}</p>
      <div className="rule-field-grid">
        <div><strong>{t('timeline.sortTitle')}</strong><span>{t('timeline.sortControls')}</span></div>
        <div><strong>{t('timeline.scoreTitle')}</strong><span>{t('timeline.scoreFeedback')}</span></div>
        <div><strong>{t('timeline.practice')}</strong><span>{t('timeline.soloRules')}</span></div>
        <div><strong>{t('timeline.daily')}</strong><span>{t('timeline.dailyRules')}</span></div>
        <div><strong>{t('timeline.friend')}</strong><span>{t('timeline.friendHint')}</span></div>
      </div>
      <details className="timeline-rules-detail">
        <summary>{t('timeline.hand')} · {t('timeline.mode')}</summary>
        <p>{t('timeline.roundSizes')}</p>
        {TIMELINE_HANDS.map((hand) => (
          <section key={hand} aria-label={t('timeline.handSize', { size: hand })}>
            <h4>{t('timeline.handSize', { size: hand })}</h4>
            <div className="rule-field-grid">
              {TIMELINE_MODES.map((mode) => (
                <div key={mode}>
                  <strong>{t(timelineModeLabel(mode))}</strong><span>{t(timelineModeRuleLabel(mode, hand))}</span>
                </div>
              ))}
            </div>
          </section>
        ))}
      </details>
    </article>
  );
}

export default function GameRulesDialog({
  variant,
  onClose,
}: {
  variant: GameRulesVariant;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const soupOnly = variant === 'turtle-soup';
  const locationOnly = variant === 'location';
  const timelineOnly = variant === 'timeline-sort';
  const gridOnly = variant === 'grid';
  const chainOnly = variant === 'cs-chain';
  const cardOnly = variant === 'card-link';
  const prefix = EVENT_PREFIX[variant];
  const requiredBundles = getRulesBundles(variant);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const [bundlesReady, setBundlesReady] = useState(() => requiredBundles.every(hasLoadedI18nBundle));

  useEffect(() => {
    if (requiredBundles.every(hasLoadedI18nBundle)) {
      setBundlesReady(true);
      return;
    }
    setBundlesReady(false);
    let active = true;
    void ensureI18nBundles(...requiredBundles).then(() => {
      if (active) setBundlesReady(true);
    });
    return () => {
      active = false;
    };
  }, [requiredBundles]);

  useEffect(() => {
    const unlockScroll = lockBodyScroll();
    closeRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
      if (event.key === 'Tab') {
        const nodes = dialogRef.current?.querySelectorAll<HTMLElement>('button:enabled, summary, a[href], [tabindex="0"]');
        if (!nodes?.length) return;
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      unlockScroll();
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  return (
    <ModalPortal>
      <div
        className="game-rules-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <div
          className={`game-rules-dialog${soupOnly ? ' soup-rules-dialog' : ''}`}
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
        >
          <header className="game-rules-dialog-heading">
            <span className="game-rules-heading-icon" aria-hidden="true">
              <BookOpen size={24} />
            </span>
            <div className="game-rules-heading-copy">
              <span className="game-rules-kicker">HOW TO PLAY</span>
              <h2 id={titleId}>
                {gridOnly
                  ? `${t('grid.title')} · ${t('rules.trigger')}`
                  : chainOnly
                    ? `${t('chain.title')} · ${t('rules.trigger')}`
                    : timelineOnly
                      ? t('timeline.rulesTitle')
                      : cardOnly
                        ? `${t('card.title')} · ${t('card.rules')}`
                        : t(soupOnly ? 'soup.rules' : locationOnly ? 'location.rulesTitle' : 'rules.title')}
              </h2>
              {!timelineOnly && !gridOnly && !chainOnly && (
                <p>{t(soupOnly ? 'soup.description' : locationOnly ? 'location.rulesDescription' : cardOnly ? 'card.description' : 'rules.description')}</p>
              )}
            </div>
            {!cardOnly && !timelineOnly && !gridOnly && !chainOnly && (
              <strong className="guess-limit">
                {soupOnly ? t('soup.questionBudget', { count: SOUP_MAX_ATTEMPTS }) : locationOnly ? t('location.rulesLimit') : <><span>{t('rules.max')}</span> {t('rules.guesses')}</>}
              </strong>
            )}
            <button
              ref={closeRef}
              className="confirm-close"
              type="button"
              aria-label={t('rules.close')}
              onClick={onClose}
              data-umami-event={`${prefix}-rules-close`}
            >
              <X size={18} />
            </button>
          </header>

          <div className="game-rules-dialog-body" tabIndex={0}>
            {!bundlesReady ? (
              <div className="page-loading" role="status"><div className="spinner" /></div>
            ) : gridOnly ? <GridRulesContent /> : chainOnly ? <ChainRulesContent /> : timelineOnly ? <TimelineRulesContent /> : soupOnly ? <SoupRulesContent /> : locationOnly ? <LocationRulesContent /> : cardOnly ? (
              <>
                <Suspense fallback={<div className="page-loading" role="status"><div className="spinner" /></div>}>
                  <LazyCardLinkRulesContent />
                </Suspense>
                <article className="rule-panel" aria-label={t('card.rules')}>
                  <p>{t('card.instructions')}</p>
                  <p className="muted">{t('card.notice')}</p>
                </article>
              </>
            ) : (
              <>
                <div className="rule-quick-guide" aria-label={t('rules.feedbackLabel')}>
                  <div className="rule-feedback rule-feedback-correct">
                    <span className="rule-color-swatch" aria-hidden="true" />
                    <div><strong>{t('rules.greenTitle')}</strong><span>{t('rules.greenText')}</span></div>
                  </div>
                  <div className="rule-feedback rule-feedback-close">
                    <span className="rule-color-swatch" aria-hidden="true" />
                    <div><strong>{t('rules.yellowTitle')}</strong><span>{t('rules.yellowText')}</span></div>
                  </div>
                  <div className="rule-feedback rule-feedback-wrong">
                    <span className="rule-color-swatch" aria-hidden="true" />
                    <div><strong>{t('rules.grayTitle')}</strong><span>{t('rules.grayText')}</span></div>
                  </div>
                  <div className="rule-feedback rule-feedback-arrow">
                    <span className="rule-arrow-pair" aria-hidden="true"><ArrowUp size={16} /><ArrowDown size={16} /></span>
                    <div><strong>{t('rules.arrowTitle')}</strong><span>{t('rules.arrowText')}</span></div>
                  </div>
                </div>

                <div className="rule-sections">
                  <article className="rule-panel rule-panel-main">
                    <div className="rule-panel-title">
                      <span aria-hidden="true"><Target size={20} /></span>
                      <div><small>01</small><h3>{t('rules.guessTitle')}</h3></div>
                    </div>
                    <p>{t('rules.guessIntro')}</p>
                    <div className="rule-field-grid">
                      <div>
                        <strong>{t('rules.exactTitle')}</strong>
                        <span>{t('rules.exactText')}</span>
                      </div>
                      <div>
                        <strong>{t('rules.teamTitle')}</strong>
                        <span>{t('rules.teamText')}</span>
                      </div>
                      <div>
                        <strong>{t('rules.regionTitle')}</strong>
                        <span>{t('rules.regionText')}</span>
                      </div>
                      <div>
                        <strong>{t('rules.ageTitle')}</strong>
                        <span>{t('rules.ageText')}</span>
                      </div>
                      <div>
                        <strong>{t('rules.majorTitle')}</strong>
                        <span>{t('rules.majorText')}</span>
                      </div>
                    </div>
                    <div className="rule-result-notes">
                      <p><span className="rule-result-icon rule-result-win"><Flag size={15} /></span><strong>{t('rules.winLabel')}</strong>{t('rules.winText')}</p>
                      <p><span className="rule-result-icon rule-result-loss">8</span><strong>{t('rules.lossLabel')}</strong>{t('rules.lossText')}</p>
                    </div>
                  </article>

                  <article className="rule-panel rule-panel-multi">
                    <div className="rule-panel-title">
                      <span aria-hidden="true"><Users size={20} /></span>
                      <div><small>02</small><h3>{t('rules.multiTitle')}</h3></div>
                    </div>
                    <ul className="rule-list">
                      <li><Eye size={17} aria-hidden="true" /><span>{t('rules.multiInfo')}</span></li>
                      <li><span className="rule-list-number">6s</span><span>{t('rules.multiReveal')}</span></li>
                      <li><Flag size={17} aria-hidden="true" /><span>{t('rules.multiSurrender')}</span></li>
                    </ul>
                  </article>

                  <article className="rule-panel rule-panel-regions">
                    <div className="rule-panel-title">
                      <span aria-hidden="true"><MapPinned size={20} /></span>
                      <div><small>03</small><h3>{t('rules.regionsTitle')}</h3></div>
                    </div>
                    <p>{t('rules.regionsIntro')}</p>
                    <div className="region-list">
                      {REGIONS.map((region) => (
                        <div className="region-item" key={region}>
                          <strong>{t(`rules.regions.${region}.name`)}</strong>
                          <span>{t(`rules.regions.${region}.countries`)}</span>
                        </div>
                      ))}
                    </div>
                  </article>
                  <SoupRulesContent />
                  <LocationRulesContent />
                  <Suspense fallback={<div className="page-loading" role="status"><div className="spinner" /></div>}>
                    <LazyCardLinkRulesContent />
                  </Suspense>
                  <TimelineRulesContent />
                  <ChainRulesContent />
                  <GridRulesContent />
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
