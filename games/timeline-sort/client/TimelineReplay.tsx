import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export function TimelineDialog({ title, close, children, wide = false }: {
  title: string; close: () => void; children: ReactNode; wide?: boolean;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    const trigger = document.activeElement;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      if (dialog?.open) dialog.close?.();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);
  return <dialog ref={ref} className={'replay-dialog ' + (wide ? 'ts-replay' : 'ts-bank-dialog')} aria-label={title}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) close();
    }}
    onCancel={event => { event.preventDefault(); close(); }}>
    <header className="replay-heading"><h2>{title}</h2>
      <button className="confirm-close" aria-label={t('common.close')} onClick={close}><X size={18} /></button></header>
    <div className={wide ? "replay-dialog-body ts-page" : "replay-dialog-body"}>{children}</div>
  </dialog>;
}

export default function TimelineReplay({ close, children }: { close: () => void; children: ReactNode }) {
  const { t } = useTranslation();
  return <TimelineDialog wide close={close} title={t('timeline.replay')}>{children}</TimelineDialog>;
}
