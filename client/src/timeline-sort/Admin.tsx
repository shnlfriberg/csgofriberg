import { MediaImport } from './MediaImport';
import { NewsLibraryAdmin } from './NewsLibraryAdmin';
import { PoolCounts } from './PoolCounts';
import { HANDS, modeLabel, type Hand, type Importance, type Mode, type PoolSummary } from './types';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errMsg } from '../api/client';
interface Counts extends PoolSummary {
  total: number;
  importance?: Partial<Record<Importance | 'ungraded', number>>;
}
interface Catalog {
  current: {
    revision: number;
    version: string;
    entry_enabled: boolean | number;
    games_enabled: boolean | number;
  };
  activeSummary?: Counts;
  releases: { version: string; summary: Counts; created_at: number | string }[];
}
interface Preview extends Counts {
  version: string;
  added: number;
  changed: number;
  removed: number;
}

function CatalogCounts({ counts }: { counts: Counts }) {
  const { t } = useTranslation();
  return (
    <>
      <p>{t('timeline.counts', { total: counts.total })}</p>
      <PoolCounts counts={counts} />
      {counts.importance && (
        <p>{t('timeline.importanceCounts', {
          historical: 0,
          important: 0,
          general: 0,
          routine: 0,
          reference: 0,
          ungraded: 0,
          ...counts.importance,
        })}</p>
      )}
    </>
  );
}
export default function TimelineAdmin() {
  const { t } = useTranslation();
  const [catalog, setCatalog] = useState<Catalog | null>(null),
    [file, setFile] = useState<File | null>(null),
    [preview, setPreview] = useState<Preview | null>(null);
  const [importMode, setImportMode] = useState<'merge' | 'replace'>('merge');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  async function refresh() {
    setCatalog((await api.get('/admin/timeline-sort')).data);
    setPreview(null);
  }
  useEffect(() => {
    void refresh().catch((e) => setError(errMsg(e)));
  }, []);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      const details = (
        e as {
          response?: {
            data?: {
              issues?: { path: string; message: string }[];
              reason?: string;
              missing?: unknown[];
              unavailable?: Mode[];
              unavailableByHand?: Partial<Record<Hand, Mode[]>>;
            };
          };
        }
      )?.response?.data;
      const unavailable = details?.unavailable;
      const hands = HANDS.flatMap((hand) => {
        const modes = details?.unavailableByHand?.[hand];
        return modes?.length
          ? [t('timeline.unavailableHandModes', { size: hand, modes: modes.map((mode) => t(modeLabel(mode))).join(' / ') })]
          : [];
      });
      const context = hands.length ? hands.join(' ') : unavailable?.length
        ? t('timeline.unavailableModes', {
          modes: unavailable.map((mode) => t(modeLabel(mode))).join(' / '),
        })
        : (details?.issues?.map((i) => i.path + ' ' + i.message).join(' · ') ??
          details?.reason ??
          details?.missing?.join(', '));
      setError(
        (e instanceof SyntaxError ? t('timeline.invalid') : errMsg(e)) + (context ? ' · ' + context : ''),
      );
    } finally {
      setBusy(false);
    }
  }
  async function upload(publish: boolean) {
    if (!file || !catalog) return;
    const raw = (await file.text()).trim();
    let manifest;
    try {
      manifest = JSON.parse(raw);
    } catch {
      manifest = {
        format: 1,
        cards: raw
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      };
    }
    if (Array.isArray(manifest)) manifest = { format: 1, cards: manifest };
    else if (manifest && typeof manifest === 'object' && 'id' in manifest)
      manifest = { format: 1, cards: [manifest] };
    const r = await api.post('/admin/timeline-sort/import', {
      manifest,
      importMode,
      publish,
      revision: catalog.current.revision,
    });
    setPreview(publish ? null : r.data);
    if (publish) await refresh();
  }
  async function download(version: string) {
    const r = await api.get('/admin/timeline-sort/export/' + version, { responseType: 'blob' });
    const link = document.createElement('a');
    const url = URL.createObjectURL(r.data);
    link.href = url;
    link.download = 'timeline-sort-' + version.slice(0, 12) + '.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <section className="admin-panel">
      <h2>{t('timeline.bank')}</h2>
      <NewsLibraryAdmin />
      <MediaImport />
      {error && (
        <p role="alert">
          {error} <button onClick={() => void run(refresh)}>{t('timeline.retry')}</button>
        </p>
      )}
      {catalog && (
        <div>
          {(['entry', 'newGames'] as const).map((flag) => {
            const settings = {
              entry: !!catalog.current.entry_enabled,
              newGames: !!catalog.current.games_enabled,
            };
            return (
              <label key={flag}>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={settings[flag]}
                  onChange={() =>
                    void run(async () => {
                      await api.post('/admin/timeline-sort/settings', {
                        ...settings,
                        [flag]: !settings[flag],
                        revision: catalog.current.revision,
                      });
                      await refresh();
                    })
                  }
                />
                {t('timeline.' + flag)}
              </label>
            );
          })}
        </div>
      )}
      <label>
        {t('timeline.importMode')}{' '}
        <select
          disabled={busy}
          value={importMode}
          onChange={(e) => {
            setImportMode(e.target.value as 'merge' | 'replace');
            setPreview(null);
          }}
        >
          <option value="merge">{t('timeline.merge')}</option>
          <option value="replace">{t('timeline.replaceCatalog')}</option>
        </select>
      </label>
      <label>
        {t('timeline.choose')}{' '}
        <input
          type="file"
          disabled={busy}
          accept=".json,.jsonl"
          onChange={(e) => {
            setFile(e.target.files?.[0] ?? null);
            setPreview(null);
          }}
        />
      </label>
      <button
        className="btn"
        disabled={busy || !file || !catalog}
        onClick={() => void run(() => upload(false))}
      >
        {t('timeline.preview')}
      </button>
      {preview && (
        <div>
          <p>{t('timeline.diff', { ...preview })}</p>
          <CatalogCounts counts={preview} />
          <button className="btn primary" disabled={busy} onClick={() => void run(() => upload(true))}>
            {t('timeline.publish')}
          </button>
        </div>
      )}
      {catalog?.releases.map((r) => (
        <article key={r.version}>
          <p>
            {r.version === catalog.current.version ? t('timeline.current') : t('timeline.release')}{' '}
            <code>{r.version.slice(0, 12)}</code> · {new Date(Number(r.created_at)).toLocaleDateString()}
          </p>
          <CatalogCounts counts={r.version === catalog.current.version ? (catalog.activeSummary ?? r.summary) : r.summary} />
          <button className="btn" disabled={busy} onClick={() => void run(() => download(r.version))}>
            {t('timeline.export')}
          </button>
          {r.version !== catalog.current.version && (
            <button
              className="btn"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await api.post('/admin/timeline-sort/activate', {
                    version: r.version,
                    revision: catalog.current.revision,
                  });
                  setPreview(null);
                  await refresh();
                })
              }
            >
              {t('timeline.activate')}
            </button>
          )}
        </article>
      ))}
    </section>
  );
}
