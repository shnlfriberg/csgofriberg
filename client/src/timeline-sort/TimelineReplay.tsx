import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export default function TimelineReplay({ close, children }: { close: () => void; children: ReactNode }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    const trigger = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);
  return <dialog ref={ref} className="replay-dialog ts-replay" aria-label={t('timeline.replay')}
    onCancel={event => { event.preventDefault(); close(); }}>
    <header className="replay-heading"><h2>{t('timeline.title')} · {t('timeline.replay')}</h2>
      <button className="confirm-close" aria-label={t('replay.close')} onClick={close}><X size={18} /></button></header>
    <div className="replay-dialog-body ts-page">{children}</div>
  </dialog>;
}
