import { useTranslation } from 'react-i18next';
import type { Summary } from './types';
export function SummaryList({ value }: { value: Summary }) {
  const { t } = useTranslation();
  return (
    <dl className="player-stats-list">
      {(['completed', 'perfect', 'abandoned', 'hitRate', 'perfectRate', 'pairRate'] as const).map((k) => (
        <div key={k}>
          <dt>{t('timeline.' + k)}</dt>
          <dd>{k.endsWith('Rate') ? (value[k] * 100).toFixed(1) + '%' : value[k]}</dd>
        </div>
      ))}
    </dl>
  );
}
