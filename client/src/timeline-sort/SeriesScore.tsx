import { useTranslation } from 'react-i18next';
import type { Series } from './types';

export function SeriesScore({ series, names, side }: { series: Series; names: string[]; side: number }) {
  const { t } = useTranslation();
  const name = (index: number) => index === side ? t('timeline.seriesYou') : names[index];
  const round = series.roundResult;
  return (
    <div className="ts-series" aria-live="polite">
      <strong>{t('timeline.seriesRound', { bo: series.bestOf, n: series.number })}</strong>
      <p>{name(0)} {series.wins[0]} – {series.wins[1]} {name(1)}</p>
      {round && <p>{t('timeline.series_' + round.outcome, { name: round.winner === null ? '' : name(round.winner) })}</p>}
      {series.winner !== null && <strong>{t('timeline.series_' + series.status, { name: name(series.winner) })}</strong>}
      {series.status === 'expired' && <strong>{t('timeline.series_expired')}</strong>}
    </div>
  );
}
