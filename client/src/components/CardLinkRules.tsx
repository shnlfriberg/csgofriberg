import { useTranslation } from 'react-i18next';
import { RULES as CARD_RULES } from '@friberg/card-link-core';
import CardLinkIcon from './CardLinkIcon';
import DifficultyRules from '../card-link/DifficultyRules';

export default function CardLinkRulesContent() {
  const { t } = useTranslation();
  return (
    <article className="rule-panel rule-panel-main" aria-label={t('card.title')}>
      <div className="rule-panel-title">
        <span aria-hidden="true"><CardLinkIcon size={20} /></span>
        <div><small>06</small><h3>{t('card.title')}</h3></div>
      </div>
      <p>{t('card.homeRules.objective')}</p>
      <div className="rule-field-grid rule-card-grid">
        {['unlimited', 'limited', 'credits', 'teammates', 'recovery', 'scoring'].map((key) => (
          <div key={key}>
            <strong>{t(`card.homeRules.${key}Title`)}</strong>
            <span>{t(`card.homeRules.${key}`, { handSize: CARD_RULES.handSize, maxTokens: CARD_RULES.maxTokens })}</span>
          </div>
        ))}
      </div>
      <DifficultyRules />
      <p>{t('card.dailySettings')} {t('card.dailyRankingRules')}</p>
    </article>
  );
}
