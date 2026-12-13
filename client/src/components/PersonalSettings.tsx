import { Settings } from 'lucide-react';
import { lazy, Suspense, useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

const loadPersonalSettingsDialog = () => import('./PersonalSettingsDialog');
const LazyPersonalSettingsDialog = lazy(loadPersonalSettingsDialog);

interface PersonalSettingsProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export default function PersonalSettings({ open: openProp, onOpenChange }: PersonalSettingsProps = {}) {
  const { t } = useTranslation();
  const [internalOpen, setInternalOpen] = useState(false);
  const open = openProp ?? internalOpen;
  const triggerRef = useRef<HTMLButtonElement>(null);

  const preload = useCallback(() => {
    void loadPersonalSettingsDialog();
  }, []);

  const setOpen = useCallback((next: boolean) => {
    if (openProp === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  }, [onOpenChange, openProp]);

  const close = useCallback(() => {
    setOpen(false);
  }, [setOpen]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="btn btn-ghost btn-sm personal-settings-trigger"
        aria-label={t('settings.title')}
        title={t('settings.title')}
        onMouseEnter={preload}
        onFocus={preload}
        onPointerDown={preload}
        onClick={() => setOpen(true)}
        data-umami-event="personal-settings-open"
      >
        <Settings size={15} />
        <span className="btn-text">{t('settings.title')}</span>
      </button>
      {open && (
        <Suspense fallback={null}>
          <LazyPersonalSettingsDialog onClose={close} returnFocusRef={triggerRef} />
        </Suspense>
      )}
    </>
  );
}
