import { useTranslation } from 'react-i18next';
import { HANDS, MODES, modeLabel, type PoolSummary } from './types';

export function PoolCounts({ counts }: { counts: PoolSummary }) {
  const { t } = useTranslation();
  const modes = MODES.filter((mode) => typeof counts[mode] === 'number');
  const rule = counts.rule ?? (counts.easy === undefined && counts.historian === undefined ? 1 : undefined);
  const handAvailability = counts.availabilityByHand ?? { 5: counts.availability, 7: undefined };
  if (!modes.length) return null;
  return (
    <>
      <p>
        {t('timeline.playableCounts', {
          counts: modes.map((mode) => `${t(modeLabel(mode, rule))} ${counts[mode]}`).join(' · '),
        })}
      </p>
      {HANDS.map((hand) => {
        const unavailable = MODES.filter((mode) => handAvailability[hand]?.[mode] === false);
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
