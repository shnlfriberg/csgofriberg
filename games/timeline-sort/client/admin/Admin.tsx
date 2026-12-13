import { MediaImport } from './MediaImport';
import { Panel, Segmented } from '../../../../client/src/components/admin/ui';
import '../news-library.css';
import { PoolCounts } from '../PoolCounts';
import { HANDS, modeLabel, type Hand, type Importance, type Mode, type PoolSummary } from '../types';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errMsg } from '../../../../client/src/api/client';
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
  revision: number;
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
  const [tool, setTool] = useState<'import' | 'history' | 'settings'>('import');
  const [notice, setNotice] = useState('');
  const [importMode, setImportMode] = useState<'merge' | 'replace'>('merge');
  const [working, setWorking] = useState(false),
    [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const busy = working || refreshing;
  const catalogRequest = useRef(0);
  async function refresh() {
    const request = ++catalogRequest.current;
    setPreview(null);
    setRefreshing(true);
    try {
      const response = await api.get('/admin/timeline-sort');
      if (catalogRequest.current === request) setCatalog(response.data);
    } catch (e) {
      if (catalogRequest.current === request) {
        setCatalog(null);
        throw e;
      }
    } finally {
      if (catalogRequest.current === request) setRefreshing(false);
    }
  }
  useEffect(() => {
    const reload = () => { void refresh().catch((e) => setError(errMsg(e))); };
    reload();
    window.addEventListener('timeline-catalog-changed', reload);
    return () => window.removeEventListener('timeline-catalog-changed', reload);
  }, []);
  async function run(action: () => Promise<void>) {
    setWorking(true);
    setError('');
    setNotice('');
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
      setWorking(false);
    }
  }
  async function upload(publish: boolean) {
    if (!file || !catalog || (publish && preview?.revision !== catalog.current.revision)) return;
    const request = catalogRequest.current;
    const revision = catalog.current.revision;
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
      revision,
    }, { timeout: 120_000 });
    if (!publish && request === catalogRequest.current) setPreview({ ...r.data, revision });
    if (publish) {
      window.dispatchEvent(new Event('timeline-catalog-changed'));
      setNotice(t('timeline.catalogPublished'));
    }
  }
  async function download(version: string) {
    const r = await api.get('/admin/timeline-sort/export/' + version, { responseType: 'blob', timeout: 120_000 });
    const link = document.createElement('a');
    const url = URL.createObjectURL(r.data);
    link.href = url;
    link.download = 'timeline-sort-' + version.slice(0, 12) + '.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const active = catalog?.releases.find(release => release.version === catalog.current.version);
  const history = catalog?.releases.filter(release => release.version !== catalog.current.version) ?? [];
  return (
    <div className="admin-stack timeline-admin">
      {error && <div className="admin-callout is-danger" role="alert">
        {error} <button className="btn btn-sm" disabled={busy} onClick={() => void run(refresh)}>{t('timeline.retry')}</button>
      </div>}
      {notice && <p className="admin-callout" role="status">{notice}</p>}
      {!catalog && !error && <p className="admin-loading" role="status">{t('common.loading')}</p>}
      {catalog && active && (
        <Panel title={t('timeline.current')}
          description={<>{t('timeline.revisionLabel', { revision: catalog.current.revision })} · {new Date(Number(active.created_at)).toLocaleDateString()} · <code title={active.version}>{active.version.slice(0, 12)}</code></>}
          actions={<button className="btn" disabled={busy} onClick={() => void run(() => download(active.version))}>{t('timeline.export')}</button>}>
          <div className="timeline-catalog-counts"><CatalogCounts counts={catalog.activeSummary ?? active.summary} /></div>
        </Panel>
      )}
      <div className="timeline-tools">
        <Segmented label={t('timeline.catalogTools')} value={tool} onChange={setTool}
          options={[
            { value: 'import', label: t('timeline.importCards') }, { value: 'history', label: t('timeline.versionHistory') },
            { value: 'settings', label: t('timeline.mediaSettings') },
          ]} />
      </div>
      <div hidden={tool !== 'import'}>
        <Panel title={t('timeline.importCards')}>
          <div className="timeline-import-fields">
            <label className="admin-field">{t('timeline.choose')}
              <input className="input" type="file" disabled={busy} accept=".json,.jsonl" onChange={e => {
                setFile(e.target.files?.[0] ?? null); setPreview(null); setNotice('');
              }} />
            </label>
            <label className="admin-field">{t('timeline.importMode')}
              <select className="input" value={importMode} disabled={busy} onChange={e => {
                setImportMode(e.target.value as 'merge' | 'replace'); setPreview(null); setNotice('');
              }}>
                <option value="merge">{t('timeline.merge')}</option>
                <option value="replace">{t('timeline.replaceCatalog')}</option>
              </select>
            </label>
            <button className="btn" disabled={busy || !file || !catalog} onClick={() => void run(() => upload(false))}>{t('timeline.preview')}</button>
          </div>
          {preview && <div className="admin-callout timeline-preview">
            <strong role="status">{t('timeline.diff', { ...preview })}</strong>
            <CatalogCounts counts={preview} />
            <button className="btn primary" disabled={busy} onClick={() => void run(() => upload(true))}>{t('timeline.publish')}</button>
          </div>}
        </Panel>
      </div>
      {tool === 'history' && catalog && (
        <Panel title={t('timeline.versionHistory')}>
          {history.length === 0 && <p className="muted">{t('timeline.noHistory')}</p>}
          {history.map(release => (
            <article className="timeline-version" key={release.version}>
              <details>
                <summary>{new Date(Number(release.created_at)).toLocaleDateString()} · {t('timeline.counts', { total: release.summary.total })}</summary>
                <code>{release.version}</code><CatalogCounts counts={release.summary} />
              </details>
              <div className="admin-panel-actions">
                <button className="btn btn-sm" disabled={busy} onClick={() => void run(() => download(release.version))}>{t('timeline.export')}</button>
                <button className="btn btn-sm" disabled={busy} onClick={() => void run(async () => {
                  await api.post('/admin/timeline-sort/activate', { version: release.version, revision: catalog.current.revision });
                  window.dispatchEvent(new Event('timeline-catalog-changed')); setNotice(t('timeline.versionActivated'));
                })}>{t('timeline.activate')}</button>
              </div>
            </article>
          ))}
        </Panel>
      )}
      <div hidden={tool !== 'settings'} className="admin-stack">
        <Panel title={t('timeline.gameSettings')}>
          {catalog && <div className="admin-switch-list">
            {(['entry', 'newGames'] as const).map(flag => {
              const settings = { entry: !!catalog.current.entry_enabled, newGames: !!catalog.current.games_enabled };
              return <label key={flag} className="admin-switch-row">
                <strong>{t('timeline.' + flag)}</strong>
                <span className="admin-switch"><input type="checkbox" checked={settings[flag]} disabled={busy}
                  onChange={() => void run(async () => {
                    await api.post('/admin/timeline-sort/settings', { ...settings, [flag]: !settings[flag], revision: catalog.current.revision });
                    window.dispatchEvent(new Event('timeline-catalog-changed'));
                  })} /></span>
              </label>;
            })}
          </div>}
        </Panel>
        <MediaImport />
      </div>
    </div>
  );
}
