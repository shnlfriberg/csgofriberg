import { useEffect, useRef } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import ModalPortal from '../components/ModalPortal';
import { lockBodyScroll } from '../utils/scrollLock';

export default function MatchReportDialog({
  open,
  opponentName,
  description,
  busy,
  onDescriptionChange,
  onClose,
  onSubmit,
}: {
  open: boolean;
  opponentName: string;
  description: string;
  busy: boolean;
  onDescriptionChange: (value: string) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const unlockScroll = lockBodyScroll();
    const focusDialog = () =>
      dialogRef.current
        ?.querySelector<HTMLElement>('textarea, button, [href], input, select, [tabindex]:not([tabindex="-1"])')
        ?.focus();
    const frame = window.requestAnimationFrame(focusDialog);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], [tabindex]:not([tabindex="-1"])'
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.cancelAnimationFrame(frame);
      unlockScroll();
      document.removeEventListener('keydown', onKeyDown);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <ModalPortal>
      <div
        className="confirm-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <div
          ref={dialogRef}
          className="confirm-dialog match-report-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="match-report-title"
          tabIndex={-1}
        >
          <div className="confirm-icon" aria-hidden="true">
            <AlertTriangle size={22} />
          </div>
          <div className="confirm-content">
            <div className="confirm-heading">
              <h2 id="match-report-title">{t('multi.reportTitle')}</h2>
              <button
                className="confirm-close"
                type="button"
                aria-label={t('common.close')}
                onClick={onClose}
              >
                <X size={18} />
              </button>
            </div>
            <p>{t('multi.reportMessage', { player: opponentName })}</p>
            <textarea
              className="input match-report-input"
              value={description}
              maxLength={50}
              rows={3}
              placeholder={t('multi.reportPlaceholder')}
              onChange={(event) => onDescriptionChange(event.target.value.slice(0, 50))}
            />
            <div className="match-report-counter">{description.length}/50</div>
            <div className="confirm-actions">
              <button className="btn btn-ghost" type="button" onClick={onClose}>
                {t('common.cancel')}
              </button>
              <button className="btn btn-warning" type="button" disabled={busy} onClick={onSubmit}>
                <AlertTriangle size={15} />
                {t('multi.submitReport')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
