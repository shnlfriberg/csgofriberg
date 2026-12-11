import { useTranslation } from 'react-i18next';
import type { Career } from './types';

export default function CareerSummary({ value }: { value: Career }) {
  const { t } = useTranslation();
  return <dl className="player-stats-list">
    <div><dt>{t('grid.played')}</dt><dd>{value.played}</dd></div>
    <div><dt>{t('grid.perfect')}</dt><dd>{value.perfect}</dd></div>
    <div><dt>{t('grid.avg')}</dt><dd>{value.played ? value.average.toFixed(1) + '/9' : '—'}</dd></div>
    <div><dt>{t('grid.bestScore')}</dt><dd>{value.played ? value.best + '/9' : '—'}</dd></div>
  </dl>;
}
