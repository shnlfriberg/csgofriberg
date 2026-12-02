import { useTranslation } from 'react-i18next';
import { HANDS, type Hand } from './types';

export function HandSelect({
  hand,
  onChange,
  disabled,
}: {
  hand: Hand;
  onChange: (hand: Hand) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <label>
      {t('timeline.hand')}{' '}
      <select value={hand} disabled={disabled} onChange={(e) => onChange(Number(e.target.value) as Hand)}>
        {HANDS.map((option) => (
          <option key={option} value={option}>{t('timeline.handSize', { size: option })}</option>
        ))}
      </select>
    </label>
  );
}
