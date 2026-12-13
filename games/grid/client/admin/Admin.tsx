import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GRID_ROLES, gridRoleFacts } from '@friberg/shared-core';
import { api, errMsg } from '../../../../client/src/api/client';
import { playerPhotoUrl } from '../../../../client/src/api/playerList';
import { FilterSelect, Panel, SearchBox, Segmented } from '../../../../client/src/components/admin/ui';
import { clue } from '../Clue';
import type { Header } from '../types';
import Database, { type GridPlayer } from './Database';
import '../grid.css';
type Fact = {
  key: string;
  value: number;
  source: string;
  evidence: string;
  checked: string;
  manual?: boolean;
  withdrawn?: boolean;
};
type Profile = { id: number; nickname: string; facts: Fact[]; portrait?: string; hltvId?: number };
type Edition = {
  format: 1;
  players: Profile[];
  teamAliases: Record<string, string>;
  roleAliases?: Record<string, string>;
  teamImages?: Record<string, string>;
};
type Catalog = {
  revision: number;
  version: string;
  edition: Edition;
  players: GridPlayer[];
  blocked: number[];
  rosters: Record<'beginner' | 'normal', number[]>;
  history: { version: string; revision: number; actor: string; created_at: number }[];
  versions: { version: string; created_at: number; actor: string }[];
};
type Preview = {
  version: string;
  eligible: number;
  headers: number;
  changes: { id: number; key: string; from: unknown; to: unknown }[];
  conflicts: { id: number; key: string; reason: string }[];
  sample: { headers: Header[]; answers: number[][] };
};
const fields = [
  'maps',
  'rating',
  'cs2Maps',
  'cs2Rating',
  'earnings',
  'retired',
  'top:2025',
  ...GRID_ROLES.map((role) => 'role:' + role),
];
const fieldGroupKeys = ['top', 'role', 'maps', 'rating', 'cs2Maps', 'cs2Rating', 'earnings', 'prize', 'qual'] as const;
const empty = (): Edition => ({ format: 1, players: [], teamAliases: {} });
export default function Admin() {
  const { t } = useTranslation();
  const L = (k: string) => t(`adminUi.gridAdmin_${k}`);
  const [level, setLevel] = useState<'beginner' | 'normal'>('normal');
  const [tool, setTool] = useState<'database' | 'players' | 'releases'>('database');
  const [includeOthers, setIncludeOthers] = useState(false);
  const [cat, setCat] = useState<Catalog>(),
    [search, setSearch] = useState(''),
    [id, setId] = useState(0),
    [filter, setFilter] = useState(''),
    [before, setBefore] = useState('');
  const [f, setF] = useState<Fact>({
    key: 'role:igl',
    value: 1,
    source: '',
    evidence: '',
    checked: new Date().toISOString().slice(0, 10),
  });
  const [preview, setPreview] = useState<Preview>(),
    [patch, setPatch] = useState<Edition>(),
    [manual, setManual] = useState(false),
    [cell, setCell] = useState(0);
  const [aliases, setAliases] = useState('{}'),
    [err, setErr] = useState(''),
    [busy, setBusy] = useState(false);
  async function load() {
    const { data } = await api.get<Catalog>('/admin/grid');
    setCat(data);
    setPreview(undefined);
    setPatch(undefined);
    setAliases(
      JSON.stringify(
        { teamAliases: data.edition.teamAliases, roleAliases: data.edition.roleAliases ?? {} },
        null,
        2,
      ),
    );
  }
  useEffect(() => {
    load().catch((e) => setErr(errMsg(e)));
  }, []);
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setErr('');
    try {
      await fn();
    } catch (e) {
      setErr(e instanceof SyntaxError ? e.message : errMsg(e));
    } finally {
      setBusy(false);
    }
  }
  async function inspect(p: Edition, isManual: boolean, difficulty = level) {
    setPreview(undefined);
    setPatch(p);
    setManual(isManual);
    const { data } = await api.post<Preview>('/admin/grid/import', {
      edition: p,
      difficulty,
      revision: cat!.revision,
      publish: false,
      manual: isManual,
    }, { timeout: 120_000 });
    setPreview(data);
    setCell(0);
  }
  const profiles = new Map(cat?.edition.players.map((p) => [p.id, p]));
  const names = new Map(cat?.players.map((p) => [p.id, p.nickname]));
  const roster = new Set(cat?.rosters[level]);
  const pictured = [...roster].filter(id => profiles.get(id)?.portrait).length;
  function hasField(facts: Fact[], key: string) {
    if (key === 'role') return gridRoleFacts(facts, cat?.edition.roleAliases).size > 0;
    return facts.some((fact) => !fact.withdrawn && fact.key.split(':')[0] === key);
  }
  const visible = (cat?.players ?? []).filter((p) => {
    const facts = profiles.get(p.id)?.facts ?? [];
    return (
      (includeOthers || roster.has(p.id)) &&
      (p.nickname.toLowerCase().includes(search.trim().toLowerCase()) || String(p.id) === search.trim()) &&
      (!filter || (filter === 'portrait' ? !profiles.get(p.id)?.portrait : !hasField(facts, filter))) &&
      (!before || facts.some((f) => f.checked < before))
    );
  });
  const person = visible.find((p) => p.id === id) ?? visible[0],
    profile = profiles.get(person?.id);
  const shownFacts = profile?.facts.filter((x) => !x.key.startsWith('role:') || fields.includes(x.key)) ?? [];
  for (const [role, fact] of gridRoleFacts(profile?.facts ?? [], cat?.edition.roleAliases)) {
    const key = 'role:' + role;
    if (!shownFacts.some((x) => x.key === key)) shownFacts.push({ ...fact, key });
  }
  useEffect(() => {
    setF({
      key: 'role:igl',
      value: 1,
      source: '',
      evidence: '',
      checked: new Date().toISOString().slice(0, 10),
    });
  }, [person?.id]);
  if (!cat)
    return (
      <section>
        <h2>{t('grid.catalog')}</h2>
        {err || t('grid.loading')}{' '}
        <button type="button" className="btn" onClick={() => act(load)}>
          {L('reload')}
        </button>
      </section>
    );
  function exportFile() {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(cat!.edition, null, 2)], { type: 'application/json' }),
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = 'grid-' + cat!.revision + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const single = (data: Partial<Profile>): Edition => ({
    ...empty(),
    players: [{ id: person.id, nickname: person.nickname, facts: [], ...data }],
  });
  function fieldLabel(key: string) {
    if (!key.startsWith('role:')) return key;
    const role = key.slice(5);
    return clue(t, { kind: 'role', value: role });
  }
  return (
    <section className="grid-admin">
      <Segmented label={t('grid.catalog')} value={tool} onChange={setTool} options={[
        { value: 'database', label: t('grid.catalog') }, { value: 'players', label: L('playersTab') }, { value: 'releases', label: L('releasesTab') },
      ]} />
      {tool === 'database' && <Database players={cat.players} profiles={cat.edition.players} revision={cat.revision}
        roleAliases={cat.edition.roleAliases}
        blocked={cat.blocked} reload={load} inspect={id=>{setId(id);setIncludeOthers(true);setBefore('');setFilter('');setSearch('');setTool('players');}} />}
      {tool !== 'database' && <>
      <Panel title={L('coverage')} actions={<FilterSelect label={t('grid.difficulty')} value={level}
        options={(['beginner', 'normal'] as const).map(value => ({ value, label: t('grid.' + value) }))}
        disabled={busy} onChange={selected => { setLevel(selected); if (patch) void act(() => inspect(patch, manual, selected)); }} />}>
        <dl className="grid-coverage">
          <div><dt>{L('people')}</dt><dd>{roster.size}</dd></div>
          <div><dt>{t('grid.portrait')}</dt><dd>{pictured} / {roster.size}</dd></div>
          <div><dt>{L('revision')}</dt><dd>{cat.revision}</dd></div>
        </dl>
      <details>
        <summary>{L('field')}</summary>
        <dl className="grid-coverage">
          {fieldGroupKeys.map(
            (key) => (
              <div key={key}>
                <dt>{t(`adminUi.gridFieldGroup_${key}`)}</dt>
                <dd>
                  {
                    [...roster].filter(
                      id => hasField(profiles.get(id)?.facts ?? [], key),
                    ).length
                  }
                </dd>
              </div>
            ),
          )}
        </dl>
      </details>
      <button type="button" className="btn" disabled={busy} onClick={() => act(() => inspect(patch ?? empty(), manual))}>{L('test')}</button>
      </Panel>
      </>}
      {err && <p role="alert">{err}</p>}
      {tool === 'releases' && <fieldset disabled={busy}>
        <legend>{L('archive')}</legend>
        <button type="button" className="btn" onClick={exportFile}>
          {L('export')}
        </button>{' '}
        <label>
          {L('import')}{' '}
          <input
            type="file"
            accept=".json"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) act(async () => inspect(JSON.parse(await file.text()), false));
              e.target.value = '';
            }}
          />
        </label>
      </fieldset>}
      {tool === 'players' && <fieldset disabled={busy}>
        <legend>{L('playersTab')}</legend>
        <SearchBox placeholder={L('search')} value={search} onChange={setSearch} />
        <label><input type="checkbox" checked={includeOthers} onChange={e => setIncludeOthers(e.target.checked)} /> {t('grid.includeOthers')}</label>
        <label>
          {L('missing')}{' '}
          <select value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">{L('all')}</option>
            <option value="portrait">{t('grid.portrait')}</option>
            {fieldGroupKeys.map((key) => (
              <option key={key} value={key}>{t(`adminUi.gridFieldGroup_${key}`)}</option>
            ))}
          </select>
        </label>
        <label>
          {L('before')} <input type="date" value={before} onChange={(e) => setBefore(e.target.value)} />
        </label>
        <select
          aria-label={L('search')}
          value={person?.id ?? ''}
          onChange={(e) => setId(Number(e.target.value))}
        >
          {visible.map((p) => (
            <option key={p.id} value={p.id}>
              {p.nickname} #{p.id}
            </option>
          ))}
        </select>
        {!person && <p role="status" className="muted">{L('noPlayers')}</p>}
        {person && (
          <>
            {profile?.portrait && <img key={profile.portrait} className="grid-admin-portrait" src={playerPhotoUrl(person.id)} alt={person.nickname} />}
            <div className="grid-admin-facts">
              {shownFacts.map((x) => (
                <button type="button" className="btn btn-sm" key={x.key} title={x.evidence} onClick={() => setF({ ...x })}>
                  {fieldLabel(x.key)} · {x.value}
                  {x.manual ? ' 🔒' : ''}
                </button>
              ))}
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                act(() => inspect(single({ facts: [f] }), true));
              }}
            >
              <label>
                {L('field')}
                <input
                  list="grid-fields"
                  pattern={'(?!role:).*|role:(' + GRID_ROLES.join('|') + ')'}
                  value={f.key}
                  required
                  onChange={(e) => setF({ ...f, key: e.target.value })}
                />
              </label>
              <datalist id="grid-fields">
                {fields.map((k) => (
                  <option key={k} value={k} label={fieldLabel(k)} />
                ))}
              </datalist>
              <label>
                {L('value')}
                <input
                  type="number"
                  min={0}
                  step="any"
                  required
                  value={f.value}
                  onChange={(e) => setF({ ...f, value: Number(e.target.value) })}
                />
              </label>
              <label>
                {L('checked')}
                <input
                  type="date"
                  required
                  value={f.checked}
                  onChange={(e) => setF({ ...f, checked: e.target.value })}
                />
              </label>
              <label>
                {L('source')}
                <input
                  type="url"
                  required
                  value={f.source}
                  onChange={(e) => setF({ ...f, source: e.target.value })}
                />
              </label>
              <label>
                {L('evidence')}
                <textarea
                  value={f.evidence}
                  required
                  onChange={(e) => setF({ ...f, evidence: e.target.value })}
                />
              </label>
              {shownFacts.some((x) => x.key === f.key) && (
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(f.withdrawn)}
                    onChange={(e) => setF({ ...f, withdrawn: e.target.checked })}
                  />
                  {L('withdraw')}
                </label>
              )}
              <button type="submit" className="btn">
                {L('preview')} · {person.nickname}
              </button>
            </form>
            <label>
              {L('image')}{' '}
              <input
                type="file"
                accept="image/*"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  act(async () => {
                    const reader = new FileReader();
                    const data = await new Promise<string>((resolve, reject) => {
                      reader.onload = () => resolve(String(reader.result).split(',')[1]);
                      reader.onerror = reject;
                      reader.readAsDataURL(file);
                    });
                    const result = await api.post('/admin/grid/media', { content: data }, { timeout: 60_000 });
                    await inspect(single({ portrait: result.data.hash }), true);
                  });
                  e.target.value = '';
                }}
              />
            </label>
          </>
        )}
      </fieldset>}
      {tool === 'releases' && <details>
        <summary>{L('alias')}</summary>
        <textarea
          aria-label={L('alias')}
          rows={6}
          value={aliases}
          onChange={(e) => setAliases(e.target.value)}
        />
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => act(() => inspect({ ...empty(), ...JSON.parse(aliases) }, true))}
        >
          {L('preview')}
        </button>
      </details>}
      {preview && patch && (
        <section>
          <h3>{L(preview.version === cat.version && !preview.conflicts.length ? 'test' : 'pending')}</h3>
          <p>
            {L('people')} {preview.eligible} · {L('changes')} {preview.changes.length} · {L('conflicts')}{' '}
            {preview.conflicts.length}
          </p>
          <details>
            <summary>
              {L('changes')} / {L('conflicts')}
            </summary>
            <div className="grid-admin-list">
              {preview.conflicts.map((c) => (
                <p key={c.id + c.key}>
                  {names.get(c.id)} · {fieldLabel(c.key)} · {c.reason}
                </p>
              ))}
              {preview.changes.map((c) => (
                <p key={c.id + c.key}>
                  {names.get(c.id)} · {fieldLabel(c.key)} · {String(c.from ?? '—')} → {String(c.to)}
                </p>
              ))}
            </div>
          </details>
          {preview.conflicts.length > 0 && (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() =>
                act(() =>
                  inspect(
                    {
                      ...patch,
                      players: patch.players
                        .filter(
                          (p) => !preview.conflicts.some((c) => c.id === p.id && c.reason === 'identity'),
                        )
                        .map((p) => ({
                          ...p,
                          facts: p.facts.filter(
                            (f) => !preview.conflicts.some((c) => c.id === p.id && c.key === f.key),
                          ),
                        })),
                    },
                    manual,
                  ),
                )
              }
            >
              {L('skip')}
            </button>
          )}
          <select aria-label={L('test')} value={cell} onChange={(e) => setCell(Number(e.target.value))}>
            {preview.sample.answers.map((_, i) => (
              <option key={i} value={i}>
                {clue(t, preview.sample.headers[3 + Math.floor(i / 3)])} ×{' '}
                {clue(t, preview.sample.headers[i % 3])}
              </option>
            ))}
          </select>
          <p>
            {L('picks')} · {preview.sample.answers[cell].map((id) => names.get(id)).join(', ')}
          </p>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || preview.conflicts.length > 0 || preview.version === cat.version}
            onClick={() =>
              act(async () => {
                await api.post('/admin/grid/import', {
                  edition: patch,
                  difficulty: level,
                  revision: cat.revision,
                  manual,
                  publish: true,
                }, { timeout: 120_000 });
                await load();
              })
            }
          >
            {L('publish')}
          </button>
        </section>
      )}
      {tool === 'releases' && <details>
        <summary>{L('versions')}</summary>
        {cat.history.map((event) => (
          <div key={event.revision}>
            #{event.revision} · {event.version.slice(0, 10)} · {event.actor} ·{' '}
            {new Date(Number(event.created_at)).toLocaleString()}
          </div>
        ))}
        {cat.versions.map((v) => (
          <p key={v.version}>
            {new Date(Number(v.created_at)).toLocaleString()} · {v.version.slice(0, 10)}{' '}
            <button
              type="button"
              className="btn"
              disabled={busy || v.version === cat.version}
              onClick={() =>
                act(async () => {
                  await api.post('/admin/grid/activate', { revision: cat.revision, version: v.version });
                  await load();
                })
              }
            >
              {L('activate')}
            </button>
          </p>
        ))}
      </details>}
    </section>
  );
}
