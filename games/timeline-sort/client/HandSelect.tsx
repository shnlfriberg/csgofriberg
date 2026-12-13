import OptionGroup from '../../../client/src/components/OptionGroup';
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
  return <OptionGroup label={t('timeline.hand')} options={HANDS} value={hand}
    onChange={onChange} disabled={disabled} format={option => t('timeline.handSize', { size: option })} />;
}
