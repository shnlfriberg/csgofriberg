export default function OptionGroup<T extends string | number>({
  label,
  options,
  value,
  onChange,
  format,
  disabled,
}: {
  label: string;
  options: readonly T[];
  disabled?: boolean;
  value: T;
  onChange: (v: T) => void;
  format: (v: T) => string;
}) {
  return (
    <div className="option-row" role="group" aria-label={label}>
      <span className="opt-label">{label}</span>
      {options.map((opt) => (
        <button
          type="button"
          aria-pressed={opt === value}
          disabled={disabled}
          key={String(opt)}
          className={`opt-btn ${opt === value ? 'active' : ''}`}
          onClick={() => onChange(opt)}
        >
          {format(opt)}
        </button>
      ))}
    </div>
  );
}
