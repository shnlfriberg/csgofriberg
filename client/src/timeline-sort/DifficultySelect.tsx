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
  return (
    <label>
      {t('timeline.mode')}{' '}
      <select value={mode} disabled={disabled} onChange={(e) => onChange(e.target.value as Mode)}>
        {MODES.map((option) => (
          <option key={option} value={option}>
            {t(modeLabel(option))}
          </option>
        ))}
      </select>
    </label>
  );
}
