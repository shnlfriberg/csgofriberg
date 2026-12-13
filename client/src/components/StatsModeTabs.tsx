import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { getStatsTabModes } from '../modes/registry';

export default function StatsModeTabs() {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const variant = params.get('variant') || 'classic';
  const tabs = getStatsTabModes();
  const selectVariant = (next: string) => {
    if (variant !== next) {
      setParams(next === 'classic' ? {} : { variant: next });
    }
  };
  return (
    <div className="soup-mode-tabs" role="tablist" aria-label={t('leaderboard.modeLabel')}>
      {tabs.map(({ statsTab }, index) => (
        <button
          type="button"
          role="tab"
          key={statsTab.variant}
          aria-selected={variant === statsTab.variant}
          tabIndex={variant === statsTab.variant ? 0 : -1}
          className={`btn ${variant === statsTab.variant ? 'active' : ''}`}
          onClick={() => selectVariant(statsTab.variant)}
          onKeyDown={(event) => {
            let nextIndex: number | null = null;
            if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
            else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
            else if (event.key === 'Home') nextIndex = 0;
            else if (event.key === 'End') nextIndex = tabs.length - 1;
            if (nextIndex === null) return;
            event.preventDefault();
            selectVariant(tabs[nextIndex].statsTab.variant);
            event.currentTarget.parentElement
              ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIndex]
              ?.focus();
          }}
        >
          {t(statsTab.labelKey)}
        </button>
      ))}
    </div>
  );
}
