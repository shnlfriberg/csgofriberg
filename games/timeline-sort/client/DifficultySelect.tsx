import OptionGroup from '../../../client/src/components/OptionGroup';
import { useTranslation } from 'react-i18next';
import { MODES, modeLabel, type Mode } from './types';

export function DifficultySelect({
  mode,
  onChange,
  disabled,
}: {
  mode: Mode;
  onChange: (mode: Mode) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return <OptionGroup label={t('timeline.mode')} options={MODES} value={mode}
    onChange={onChange} disabled={disabled} format={option => t(modeLabel(option))} />;
}
