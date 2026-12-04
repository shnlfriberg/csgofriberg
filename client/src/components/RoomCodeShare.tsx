import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from './Toast';

export default function RoomCodeShare({ code }: { code: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const codeNode = useRef<HTMLDivElement>(null);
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
  return <>
    <p className="muted">{t('multi.shareCode')}</p>
    <div className="room-code-display" ref={codeNode}>{code}</div>
    <button type="button" className="btn btn-accent" onClick={() => void copy()}>
      {copied ? <Check size={15} /> : <Copy size={15} />}
      <span aria-live="polite">{t(copied ? 'multi.copied' : 'multi.copyCode')}</span>
    </button>
  </>;
}
