import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from './Toast';

export interface RoomCodeShareProps {
  code: string;
  /** `'card'` (default) renders the full waiting-room share block; `'inline'` fits inside compact status bars/toolbars. */
  variant?: 'card' | 'inline';
  className?: string;
  /** Show text label next to the copy icon in `'inline'` mode. Default: false. */
  showLabel?: boolean;
  /** Translation key for the copy button label. Default: `'multi.copyCode'`. */
  copyLabelKey?: string;
  /** Translation key for the copied confirmation label. Default: `'multi.copied'`. */
  copiedLabelKey?: string;
}

export default function RoomCodeShare({
  code,
  variant = 'card',
  className,
  showLabel = false,
  copyLabelKey = 'multi.copyCode',
  copiedLabelKey = 'multi.copied',
}: RoomCodeShareProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const codeNode = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      const selection = window.getSelection();
      if (selection && codeNode.current) {
        selection.selectAllChildren(codeNode.current);
        try {
          if (document.execCommand('copy')) {
            selection.removeAllRanges();
            setCopied(true);
            return;
          }
        } catch { /* Leave the code selected for the device copy menu. */ }
      }
      toast.error(t('multi.copyFailed'));
      return;
    }
    setCopied(true);
  }
  if (variant === 'inline') {
    return (
      <span className={className ? `room-code-inline ${className}` : 'room-code-inline'}>
        <strong className="room-code-inline-value" ref={codeNode}>{code}</strong>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          aria-label={t(copied ? copiedLabelKey : copyLabelKey)}
          onClick={() => void copy()}
        >
          {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          {showLabel && <span>{t(copied ? copiedLabelKey : copyLabelKey)}</span>}
        </button>
        <span className="sr-only" aria-live="polite">{copied ? t(copiedLabelKey) : ''}</span>
      </span>
    );
  }
  return <>
    <p className="muted">{t('multi.shareCode')}</p>
    <div className="room-code-display" ref={(node) => { codeNode.current = node; }}>{code}</div>
    <button type="button" className="btn btn-accent" onClick={() => void copy()}>
      {copied ? <Check size={15} /> : <Copy size={15} />}
      <span aria-live="polite">{t(copied ? copiedLabelKey : copyLabelKey)}</span>
    </button>
  </>;
}
