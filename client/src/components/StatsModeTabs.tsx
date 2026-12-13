import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { getStatsTabModes } from '../modes/registry';

export default function StatsModeTabs() {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const variant = params.get('variant') || 'classic';
  return (
    <div className="soup-mode-tabs" role="tablist" aria-label={t('leaderboard.modeLabel')}>
      {getStatsTabModes().map(({ statsTab }) => (
        <button
          type="button"
          role="tab"
          key={statsTab.variant}
          aria-selected={variant === statsTab.variant}
          className={`btn ${variant === statsTab.variant ? 'active' : ''}`}
          onClick={() => {
            if (variant !== statsTab.variant) {
              setParams(statsTab.variant === 'classic' ? {} : { variant: statsTab.variant });
            }
          }}
        >
          {t(statsTab.labelKey)}
        </button>
      ))}
    </div>
  );
}
