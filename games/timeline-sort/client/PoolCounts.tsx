import { useTranslation } from 'react-i18next';
import { HANDS, MODES, modeLabel, type PoolSummary } from './types';

export function PoolCounts({ counts }: { counts: PoolSummary }) {
  const { t } = useTranslation();
  const modes = MODES.filter((mode) => typeof counts[mode] === 'number');
  const rule = counts.rule ?? (counts.easy === undefined && counts.historian === undefined ? 1 : undefined);
  if (!modes.length) return null;
  return (
    <>
      <p>
        {t('timeline.playableCounts', {
          counts: modes.map((mode) => `${t(modeLabel(mode, rule))} ${counts[mode]}`).join(' · '),
        })}
      </p>
      {HANDS.map((hand) => {
        const availability = counts.availabilityByHand?.[hand] ?? (hand === 5 ? counts.availability : undefined);
        const unavailable = MODES.filter((mode) => availability?.[mode] === false);
        return unavailable.length ? (
          <p key={hand}>{t('timeline.unavailableHandModes', {
            size: hand,
            modes: unavailable.map((mode) => t(modeLabel(mode))).join(' / '),
          })}</p>
        ) : null;
      })}
    </>
  );
}
