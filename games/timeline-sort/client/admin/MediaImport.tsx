import { Panel } from '../../../../client/src/components/admin/ui';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errMsg } from '../../../../client/src/api/client';
export function MediaImport() {
  const { t } = useTranslation(),
    [hash, setHash] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  async function upload(file?: File) {
    if (!file) return;
    setHash('');
    setError('');
    setBusy(true);
    try {
      if (file.size > 2 * 1024 * 1024) throw new RangeError();
      const content = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      setHash((await api.post('/admin/timeline-sort/media', { content }, { timeout: 60_000 })).data.approved_image);
    } catch (e) {
      setError(e instanceof RangeError ? t('errors.PAYLOAD_TOO_LARGE') : errMsg(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Panel title={t('timeline.media')} description={t('timeline.mediaHelp')}>
      <input
        className="input"
        aria-label={t('timeline.media')}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        disabled={busy}
        onChange={(e) => void upload(e.target.files?.[0])}
      />
      {hash && (
        <p>
          <code>approved_image</code>{' '}
          <input aria-label="approved_image" readOnly value={hash} onFocus={(e) => e.target.select()} />
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </Panel>
  );
}
