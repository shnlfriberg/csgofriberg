import { useCallback, useMemo, useState } from 'react';
import axios from 'axios';
import { GRID_ROLES, gridBaseRole, gridRoleFacts } from '@friberg/shared-core';
import { Download, Plus, Upload } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { api, errMsg } from '../../../../client/src/api/client';
import { useConfirm } from '../../../../client/src/components/ConfirmDialog';
import Badge from '../../../../client/src/components/Badge';
import DataTable, { type Column } from '../../../../client/src/components/DataTable';
import AdminDialog from '../../../../client/src/components/admin/AdminDialog';
import PlayerEditForm, { emptyPlayer, type PlayerForm } from '../../../../client/src/components/admin/PlayerEditForm';
import { Panel, Pagination, SearchBox, Toolbar } from '../../../../client/src/components/admin/ui';
import { playerRoleLabel } from '../../../../client/src/utils/playerRoles';
import { countryLabel, regionLabel } from '../../../../client/src/utils/playerGeography';

export type GridPlayer = PlayerForm & { id: number };
export type GridFact = {
  key: string;
  value: number;
  source: string;
  evidence: string;
  checked: string;
  withdrawn?: boolean;
};
type Profile = { id: number; facts: GridFact[] };
const nicknameOrder = new Intl.Collator('en', { numeric: true });
export default function Database({
  players,
  profiles,
  roleAliases,
  revision,
  blocked,
  reload,
  inspect,
}: {
  players: GridPlayer[];
  profiles: Profile[];
  roleAliases?: Record<string, string>;
  revision: number;
  blocked: number[];
  reload: () => Promise<void>;
  inspect: (id: number) => void;
}) {
  const { t } = useTranslation(),
    confirm = useConfirm();
  const [search, setSearch] = useState(''),
    [page, setPage] = useState(1),
    [size, setSize] = useState(50);
  const [editing, setEditing] = useState<PlayerForm | null>(null),
    [roles, setRoles] = useState<string[]>([]);
  const [source, setSource] = useState(''),
    [evidence, setEvidence] = useState('');
  const [importing, setImporting] = useState(false),
    [input, setInput] = useState(''),
    [name, setName] = useState('');
  const [preview, setPreview] = useState<{
    added: number;
    changed: number;
    removed: number;
    revision: number;
    aliasesChanged: boolean;
    teamImagesChanged: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const history = useMemo(
    () => new Map(profiles.map((p) => [p.id, [...gridRoleFacts(p.facts, roleAliases).keys()]])),
    [profiles, roleAliases],
  );
  const activeRoles = useCallback((id?: number) => history.get(id ?? 0) ?? [], [history]);
  const display = useCallback((key: string) => playerRoleLabel(key, t), [t]);
  const labels = useCallback(
    (p: GridPlayer) => {
      const base = gridBaseRole(p.role);
      const playerRoles = activeRoles(p.id);
      return GRID_ROLES.filter((r) => r === base || playerRoles.includes(r)).map(display);
    },
    [activeRoles, display],
  );
  const rows = useMemo(() => {
    const q = search.trim().normalize('NFKC').toLowerCase();
    const filtered = !q
      ? [...players]
      : players.filter((p) =>
          [
            String(p.id),
            p.nickname,
            p.nationality,
            p.region,
            p.team,
            ...p.team_history,
            ...labels(p),
          ].some((v) => v.normalize('NFKC').toLowerCase().includes(q)),
        );
    return filtered.sort((a, b) => nicknameOrder.compare(a.nickname, b.nickname) || a.id - b.id);
  }, [labels, players, search]);
  const pages = Math.max(1, Math.ceil(rows.length / size)),
    current = Math.min(page, pages);
  function open(p: PlayerForm) {
    setEditing(p);
    setRoles(activeRoles(p.id));
    setSource('');
    setEvidence('');
    setError('');
  }
  async function run(work: () => Promise<void>) {
    setError('');
    setBusy(true);
    try {
      await work();
    } catch (e) {
      setError(e instanceof SyntaxError ? e.message : errMsg(e));
    } finally {
      setBusy(false);
    }
  }
  async function save(form: PlayerForm) {
    const {
      id,
      nickname,
      nationality,
      region,
      team,
      team_history,
      age,
      role,
      major_championships,
      major_appearances,
      difficulties,
      is_active,
      is_enabled,
    } = form;
    const attributes = {
      nickname,
      nationality,
      region,
      team,
      team_history,
      age,
      role,
      major_championships,
      major_appearances,
      difficulties,
      is_active,
      is_enabled,
    };
    await api.post('/admin/grid/database/player', {
      action: 'save',
      revision,
      id,
      attributes,
      roles: roleChanged ? roles : undefined,
      source: source || undefined,
      evidence: evidence || undefined,
      checked: new Date().toISOString().slice(0, 10),
    });
    await reload();
    setEditing(null);
  }
  async function action(p: GridPlayer, kind: 'delete' | 'enable' | 'disable') {
    if (
      kind !== 'enable' &&
      !(await confirm({
        title: t(kind === 'delete' ? 'admin.deleteTitle' : 'admin.disableTitle', { player: p.nickname }),
        message: t('adminUi.gridDbScopeNotice'),
        confirmLabel: t(kind === 'delete' ? 'admin.deleteConfirm' : 'admin.disableConfirm'),
        tone: kind === 'delete' ? 'danger' : 'warning',
      }))
    )
      return;
    await run(async () => {
      await api.post('/admin/grid/database/player', { revision, id: p.id, action: kind });
      await reload();
    });
  }
  async function download() {
    const { data } = await api.get('/admin/grid/database/export', { timeout: 120_000 });
    const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'grid-database-r' + revision + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function loadFile(publish: boolean) {
    const file = JSON.parse(input);
    let data;
    try {
      ({ data } = await api.post('/admin/grid/database/import',
        { revision: preview?.revision ?? revision, file, publish }, { timeout: 120000 }));
    } catch (e) {
      if (axios.isAxiosError(e) && e.response?.data?.code === 'STALE_ROUND') {
        setPreview(null);
        await reload();
        setError(t('adminUi.gridDbStaleVersion'));
        return;
      }
      throw e;
    }
    if (publish) {
      await reload();
      setImporting(false);
    } else setPreview(data);
  }
  const columns: Column<GridPlayer>[] = [
    {
      key: 'nickname',
      title: t('adminUi.playerColumn'),
      render: (p) => (
        <span className="admin-cell-stack">
          <strong>{p.nickname}</strong>
          <small>{p.team || '—'}</small>
        </span>
      ),
    },
    {
      key: 'geo',
      title: t('adminUi.geoColumn'),
      render: (p) => (
        <span className="admin-cell-stack">
          <span>{countryLabel(t, p.nationality)}</span>
          <small>{regionLabel(t, p.region)}</small>
        </span>
      ),
    },
    {
      key: 'role',
      title: t('admin.role'),
      render: (p) => labels(p).join(' · ') || '—',
    },
    { key: 'age', title: t('admin.age') },
    {
      key: 'major',
      title: t('adminUi.majorColumn'),
      render: (p) => p.major_championships + ' / ' + p.major_appearances,
    },
    {
      key: 'difficulties',
      title: t('admin.difficulties'),
      render: (p) => p.difficulties.map((d) => t('grid.' + d)).join(' · ') || '—',
    },
    {
      key: 'status',
      title: t('adminUi.statusColumn'),
      render: (p) => (
        <span className="admin-badges">
          <Badge
            text={t(p.is_enabled ? 'admin.available' : 'admin.disabled')}
            color={p.is_enabled ? 'green' : 'gray'}
          />
          {!p.is_active && <Badge text={t('common.retired')} color="gray" />}
        </span>
      ),
    },
    {
      key: 'actions',
      title: t('admin.actions'),
      render: (p) => (
        <span className="admin-row-actions">
          <button type="button" className="admin-action" disabled={busy} onClick={() => open(p)}>
            {t('admin.edit')}
          </button>
          <button
            type="button"
            className="admin-action"
            disabled={busy || blocked.includes(p.id)}
            onClick={() => void action(p, p.is_enabled ? 'disable' : 'enable')}
          >
            {t(p.is_enabled ? 'admin.disable' : 'admin.enable')}
          </button>
          <button
            type="button"
            className="admin-action is-danger"
            disabled={busy || p.is_enabled}
            onClick={() => void action(p, 'delete')}
          >
            {t('admin.delete')}
          </button>
        </span>
      ),
    },
  ];
  const original = activeRoles(editing?.id);
  const roleChanged = roles.length !== original.length || original.some((r) => !roles.includes(r));
  return (
    <>
      <Panel flush className="admin-list-panel">
        <Toolbar
          end={
            <>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={busy}
                onClick={() => {
                  setImporting(true);
                  setInput('');
                  setName('');
                  setPreview(null);
                  setError('');
                }}
              >
                <Upload size={15} />
                {t('adminUi.importJson')}
              </button>
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void run(download)}>
                <Download size={15} />
                {t('admin.exportAction')}
              </button>
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => open({ ...emptyPlayer })}>
                <Plus size={15} />
                {t('admin.addPlayer')}
              </button>
            </>
          }
        >
          <SearchBox
            value={search}
            onChange={(s) => {
              setSearch(s);
              setPage(1);
            }}
            placeholder={t('admin.searchPlayers')}
          />
          <span>{t('adminUi.gridDbPlayerCount', { count: rows.length })}</span>
        </Toolbar>
        {error && !importing && <p role="alert">{error}</p>}
        <DataTable
          rows={rows.slice((current - 1) * size, current * size)}
          columns={columns}
          rowKey={(p) => p.id}
          empty={t('admin.noMatchPlayers')}
        />
        <Pagination
          page={current}
          pageSize={size}
          total={rows.length}
          totalPages={pages}
          loading={busy}
          onPage={setPage}
          onPageSize={(s) => {
            setSize(s);
            setPage(1);
          }}
        />
      </Panel>
      {editing && (
        <PlayerEditForm
          key={editing.id ?? 'new'}
          initial={editing}
          difficultyKeys={['beginner', 'normal']}
          difficultyName={(d) => t('grid.' + d)}
          enabledLocked={blocked.includes(editing.id ?? 0)}
          onCancel={() => setEditing(null)}
          onSubmit={save}
        >
          <fieldset className="grid-role-editor">
            <legend>{t('adminUi.gridDbRoleHistory')}</legend>
            <div className="grid-role-options">
              {GRID_ROLES.map((r) => (
                <label key={r}>
                  <input
                    type="checkbox"
                    checked={roles.includes(r)}
                    onChange={(e) =>
                      setRoles(e.target.checked ? [...roles, r] : roles.filter((v) => v !== r))
                    }
                  />
                  {display(r)}
                </label>
              ))}
            </div>
            {roleChanged && (
              <>
                <label>
                  {t('grid.source')}
                  <input
                    className="input"
                    type="url"
                    required
                    value={source}
                    onChange={(e) => setSource(e.target.value)}
                  />
                </label>
                <label>
                  {t('adminUi.gridDbRoleEvidence')}
                  <input
                    className="input"
                    required
                    maxLength={500}
                    value={evidence}
                    onChange={(e) => setEvidence(e.target.value)}
                  />
                </label>
              </>
            )}
          </fieldset>
          {editing.id && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                inspect(editing.id!);
                setEditing(null);
              }}
            >
              {t('adminUi.gridDbManageProfile')}
            </button>
          )}
        </PlayerEditForm>
      )}
      {importing && (
        <AdminDialog
          title={t('adminUi.importJson')}
          onClose={() => {
            if (!busy) setImporting(false);
          }}
          size="lg"
          footer={
            <>
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setImporting(false)}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy || !input.trim()}
                onClick={() => void run(() => loadFile(!!preview))}
              >
                {t(preview ? 'adminUi.gridDbReplaceAndPublish' : 'adminUi.gridDbPreviewReplacement')}
              </button>
            </>
          }
        >
          <p>{t('adminUi.gridDbImportDesc')}</p>
          <input
            type="file"
            accept=".json,application/json"
            disabled={busy}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f)
                void run(async () => {
                  setInput(await f.text());
                  setName(f.name);
                  setPreview(null);
                });
            }}
          />
          <p>{name}</p>
          <textarea
            className="input admin-code-input"
            aria-label={t('admin.importTitle')}
            value={name ? '' : input}
            placeholder={t('admin.importPlaceholder')}
            disabled={busy}
            onChange={(e) => {
              setName('');
              setInput(e.target.value);
              setPreview(null);
            }}
          />
          {preview && (
            <p role="status">
              {t('adminUi.gridDbDiffSummary')} · {preview.added}{' '}
              / {preview.changed} / {preview.removed}
              {preview.aliasesChanged && ' · ' + t('adminUi.gridDbAliasesChanged')}
              {preview.teamImagesChanged && ' · ' + t('adminUi.gridDbTeamImagesChanged')}
            </p>
          )}
          {error && <p role="alert">{error}</p>}
        </AdminDialog>
      )}
    </>
  );
}
