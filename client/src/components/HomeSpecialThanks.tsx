import { lazy, Suspense, useCallback, useRef, useState } from 'react';
import { HeartHandshake } from 'lucide-react';
import { useTranslation } from 'react-i18next';

const loadSpecialThanksDialog = () => import('./HomeSpecialThanksDialog');
const LazySpecialThanksDialog = lazy(loadSpecialThanksDialog);

export default function HomeSpecialThanks() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const preload = useCallback(() => {
    void loadSpecialThanksDialog();
  }, []);

  const close = useCallback(() => setOpen(false), []);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="btn btn-special-thanks"
        onMouseEnter={preload}
        onFocus={preload}
        onPointerDown={preload}
        onClick={() => setOpen(true)}
      >
        <HeartHandshake size={18} />
        {t('home.specialThanks')}
      </button>
      {open && (
        <Suspense fallback={null}>
          <LazySpecialThanksDialog onClose={close} returnFocusRef={triggerRef} />
        </Suspense>
      )}
    </>
  );
}
