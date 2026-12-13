import { useId, useRef, type RefObject } from 'react';
import { HeartHandshake, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SPECIAL_THANKS } from '../config/specialThanks';
import { useModalA11y } from '../hooks/useModalA11y';
import ModalPortal from './ModalPortal';

export default function HomeSpecialThanksDialog({
  onClose,
  returnFocusRef,
}: {
  onClose: () => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  useModalA11y({
    open: true,
    containerRef: dialogRef,
    initialFocusRef: closeButtonRef,
    returnFocusRef,
    onClose,
  });

  return (
    <ModalPortal>
      <div
        className="thanks-dialog-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <section
          ref={dialogRef}
          className="thanks-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
        >
          <header className="thanks-dialog-heading">
            <h2 id={titleId}>
              <HeartHandshake size={20} />
              {t('home.specialThanks')}
            </h2>
            <button
              ref={closeButtonRef}
              type="button"
              className="confirm-close"
              aria-label={t('home.closeSpecialThanks')}
              onClick={onClose}
            >
              <X size={18} />
            </button>
          </header>
          <ul className="thanks-dialog-list">
            {SPECIAL_THANKS.map((item) => (
              <li key={item.name}>
                <a
                  href={item.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-umami-event={item.analyticsEvent}
                >
                  <img
                    className="thanks-dialog-avatar"
                    src={item.image}
                    alt={item.name}
                    width={56}
                    height={56}
                    loading="lazy"
                    decoding="async"
                  />
                  <div className="thanks-dialog-copy">
                    <strong>{item.name}</strong>
                    {item.note && <p>{item.note}</p>}
                  </div>
                </a>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </ModalPortal>
  );
}
