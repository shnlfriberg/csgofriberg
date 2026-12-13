import { useId, useRef } from 'react';
import { Save, Trash2, XCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import ModalPortal from '../components/ModalPortal';
import { useModalA11y } from '../hooks/useModalA11y';
import {
  MAX_MULTI_GUESS_INTERVAL_SECONDS,
  MAX_MULTI_MAX_GUESSES,
  MAX_MULTI_ROUND_DURATION_SECONDS,
  MIN_MULTI_GUESS_INTERVAL_SECONDS,
  MIN_MULTI_MAX_GUESSES,
  MIN_MULTI_ROUND_DURATION_SECONDS,
  type MultiLobbyPreset,
} from '../store/multiLobbyPreferences';

export function parseNumberDraft(draft: string): number | null {
  if (!draft.trim()) return null;
  const value = Number(draft);
  return Number.isFinite(value) ? value : null;
}

export interface RoomSettingsModalProps {
  open: boolean;
  onClose: () => void;
  presets: MultiLobbyPreset[];
  selectedPresetName: string;
  presetName: string;
  onPresetNameChange: (name: string) => void;
  onApplyPreset: (preset: MultiLobbyPreset) => void;
  onSavePreset: () => void;
  onDeletePreset: (name: string) => void;
  allowSpectators: boolean;
  onAllowSpectatorsChange: (checked: boolean) => void;
  verifiedEmailOnly: boolean;
  onVerifiedEmailOnlyChange: (checked: boolean) => void;
  maxGuessesDraft: string;
  onMaxGuessesDraftChange: (draft: string, parsedValid: number | null) => void;
  maxGuessesValid: boolean;
  guessIntervalDraft: string;
  onGuessIntervalDraftChange: (draft: string, parsedValid: number | null) => void;
  guessIntervalValid: boolean;
  roundDurationDraft: string;
  onRoundDurationDraftChange: (draft: string, parsedValid: number | null) => void;
  roundDurationValid: boolean;
  advancedSettingsValid: boolean;
}

export default function RoomSettingsModal({
  open,
  onClose,
  presets,
  selectedPresetName,
  presetName,
  onPresetNameChange,
  onApplyPreset,
  onSavePreset,
  onDeletePreset,
  allowSpectators,
  onAllowSpectatorsChange,
  verifiedEmailOnly,
  onVerifiedEmailOnlyChange,
  maxGuessesDraft,
  onMaxGuessesDraftChange,
  maxGuessesValid,
  guessIntervalDraft,
  onGuessIntervalDraftChange,
  guessIntervalValid,
  roundDurationDraft,
  onRoundDurationDraftChange,
  roundDurationValid,
  advancedSettingsValid,
}: RoomSettingsModalProps) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const presetSelectId = useId();
  const presetNameId = useId();

  useModalA11y({
    open,
    containerRef: dialogRef,
    initialFocusRef: closeRef,
    onClose,
  });

  if (!open) return null;

  const selectedPreset = presets.find((preset) => preset.name === selectedPresetName);
  const selectedPresetValue = selectedPreset?.name ?? '';

  return (
    <ModalPortal>
      <div
        className="confirm-backdrop room-settings-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <div
          ref={dialogRef}
          className="confirm-dialog room-settings-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="room-settings-title"
        >
          <div className="confirm-content">
            <div className="confirm-heading">
              <h2 id="room-settings-title">{t('multi.roomSettings')}</h2>
              <button
                ref={closeRef}
                className="confirm-close"
                type="button"
                aria-label={t('common.close')}
                onClick={onClose}
              >
                <XCircle size={18} />
              </button>
            </div>
            <div className="room-preset-section">
              <div className="room-preset-field">
                <label htmlFor={presetSelectId}>{t('multi.presetSelect')}</label>
                <span className="room-preset-control">
                  <select
                    id={presetSelectId}
                    className="input"
                    value={selectedPresetValue}
                    disabled={presets.length === 0}
                    onChange={(event) => {
                      const selected = presets.find(
                        (preset) => preset.name === event.currentTarget.value
                      );
                      if (selected) onApplyPreset(selected);
                    }}
                  >
                    <option value="">{t('multi.presetChoose')}</option>
                    {presets.map((preset) => (
                      <option key={preset.name} value={preset.name}>{preset.name}</option>
                    ))}
                  </select>
                  <button
                    className="btn btn-ghost room-preset-icon-button"
                    type="button"
                    aria-label={selectedPreset
                      ? `${t('multi.deletePreset')}: ${selectedPreset.name}`
                      : t('multi.deletePreset')}
                    title={t('multi.deletePreset')}
                    disabled={!selectedPresetValue}
                    onClick={() => {
                      if (selectedPresetValue) onDeletePreset(selectedPresetValue);
                    }}
                  >
                    <Trash2 size={17} aria-hidden="true" />
                  </button>
                </span>
              </div>
              <div className="room-preset-field">
                <label htmlFor={presetNameId}>{t('multi.presetName')}</label>
                <span className="room-preset-control room-preset-save-control">
                  <input
                    id={presetNameId}
                    className="input"
                    placeholder={t('multi.presetName')}
                    value={presetName}
                    maxLength={40}
                    onChange={(event) => onPresetNameChange(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') onSavePreset();
                    }}
                  />
                  <button
                    className="btn btn-ghost"
                    type="button"
                    onClick={onSavePreset}
                    disabled={!presetName.trim() || !advancedSettingsValid}
                  >
                    <Save size={16} aria-hidden="true" />
                    {t('multi.savePreset')}
                  </button>
                </span>
              </div>
            </div>
            <div className="room-create-options room-settings-options">
              <label className="spectator-option">
                <input
                  type="checkbox"
                  checked={allowSpectators}
                  onChange={(event) => onAllowSpectatorsChange(event.target.checked)}
                />
                <span>{t('multi.allowSpectating')}</span>
              </label>
              <label className="spectator-option">
                <input
                  type="checkbox"
                  checked={verifiedEmailOnly}
                  onChange={(event) => onVerifiedEmailOnlyChange(event.target.checked)}
                />
                <span>{t('multi.verifiedRoomOnly')}</span>
              </label>
            </div>
            <div className="room-more-settings-fields">
              <label className="room-number-setting">
                <span>{t('multi.maxGuessesLabel')}</span>
                <span className="room-number-input">
                  <input
                    className="input"
                    type="number"
                    min={MIN_MULTI_MAX_GUESSES}
                    max={MAX_MULTI_MAX_GUESSES}
                    step={1}
                    aria-label={t('multi.maxGuessesLabel')}
                    aria-invalid={!maxGuessesValid}
                    aria-describedby={!maxGuessesValid ? 'max-guesses-error' : undefined}
                    value={maxGuessesDraft}
                    onChange={(event) => {
                      const draft = event.currentTarget.value;
                      const value = parseNumberDraft(draft);
                      const valid =
                        value !== null &&
                        Number.isInteger(value) &&
                        value >= MIN_MULTI_MAX_GUESSES &&
                        value <= MAX_MULTI_MAX_GUESSES
                          ? value
                          : null;
                      onMaxGuessesDraftChange(draft, valid);
                    }}
                  />
                  <span>{t('multi.guessCountUnit')}</span>
                </span>
                {!maxGuessesValid && (
                  <span id="max-guesses-error" className="room-number-error">
                    {t('multi.integerRangeError', {
                      min: MIN_MULTI_MAX_GUESSES,
                      max: MAX_MULTI_MAX_GUESSES,
                    })}
                  </span>
                )}
              </label>
              <label className="room-number-setting">
                <span>{t('multi.guessIntervalLabel')}</span>
                <span className="room-number-input">
                  <input
                    className="input"
                    type="number"
                    min={MIN_MULTI_GUESS_INTERVAL_SECONDS}
                    max={MAX_MULTI_GUESS_INTERVAL_SECONDS}
                    step={0.1}
                    aria-label={t('multi.guessIntervalLabel')}
                    aria-invalid={!guessIntervalValid}
                    aria-describedby={!guessIntervalValid ? 'guess-interval-error' : undefined}
                    value={guessIntervalDraft}
                    onChange={(event) => {
                      const draft = event.currentTarget.value;
                      const value = parseNumberDraft(draft);
                      const valid =
                        value !== null &&
                        value >= MIN_MULTI_GUESS_INTERVAL_SECONDS &&
                        value <= MAX_MULTI_GUESS_INTERVAL_SECONDS
                          ? value
                          : null;
                      onGuessIntervalDraftChange(draft, valid);
                    }}
                  />
                  <span>{t('multi.secondsUnit')}</span>
                </span>
                {!guessIntervalValid && (
                  <span id="guess-interval-error" className="room-number-error">
                    {t('multi.numberRangeError', {
                      min: MIN_MULTI_GUESS_INTERVAL_SECONDS,
                      max: MAX_MULTI_GUESS_INTERVAL_SECONDS,
                    })}
                  </span>
                )}
              </label>
              <label className="room-number-setting">
                <span>{t('multi.roundDurationLabel')}</span>
                <span className="room-number-input">
                  <input
                    className="input"
                    type="number"
                    min={MIN_MULTI_ROUND_DURATION_SECONDS}
                    max={MAX_MULTI_ROUND_DURATION_SECONDS}
                    step={1}
                    aria-label={t('multi.roundDurationLabel')}
                    aria-invalid={!roundDurationValid}
                    aria-describedby={!roundDurationValid ? 'round-duration-error' : undefined}
                    value={roundDurationDraft}
                    onChange={(event) => {
                      const draft = event.currentTarget.value;
                      const value = parseNumberDraft(draft);
                      const valid =
                        value !== null &&
                        Number.isInteger(value) &&
                        value >= MIN_MULTI_ROUND_DURATION_SECONDS &&
                        value <= MAX_MULTI_ROUND_DURATION_SECONDS
                          ? value
                          : null;
                      onRoundDurationDraftChange(draft, valid);
                    }}
                  />
                  <span>{t('multi.secondsUnit')}</span>
                </span>
                {!roundDurationValid && (
                  <span id="round-duration-error" className="room-number-error">
                    {t('multi.integerRangeError', {
                      min: MIN_MULTI_ROUND_DURATION_SECONDS,
                      max: MAX_MULTI_ROUND_DURATION_SECONDS,
                    })}
                  </span>
                )}
              </label>
            </div>
            <div className="confirm-actions">
              <button className="btn btn-accent" type="button" onClick={onClose}>
                {t('common.close')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
