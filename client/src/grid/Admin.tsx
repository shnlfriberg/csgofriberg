import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GRID_ROLES, gridRoleFacts } from '@friberg/shared-core';
import { api, errMsg } from '../api/client';
import { playerPhotoUrl } from '../api/playerList';
import { FilterSelect, Panel, SearchBox, Segmented } from '../components/admin/ui';
import { clue } from './Clue';
import type { Header } from './types';
import Database, { type GridPlayer } from './Database';
import './grid.css';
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
const copy: Record<string, string[]> = {
  coverage: ['当前难度的资料覆盖', 'Coverage at this difficulty', '選択した難易度のデータ件数'],
  playersTab: ['选手资料', 'Player profiles', '選手資料'],
  releasesTab: ['导入与版本', 'Imports and releases', 'インポート・公開履歴'],
  noPlayers: ['没有符合筛选条件的选手', 'No players match these filters', '条件に合う選手はいません'],
  withdraw: ['撤下字段', 'Withdraw field', '項目を取り下げる'],
  skip: ['保留现有值并重新预览', 'Keep existing values and preview', '既存値を保持して再確認'],
  reload: ['刷新', 'Refresh', '更新'],
  export: ['导出字段与图片引用', 'Export fields and image references', '項目と画像の参照を書き出す'],
  import: ['导入增量 JSON', 'Import JSON patch', '差分JSONを読み込む'],
  search: ['搜索昵称 / ID', 'Nickname / ID', '選手名 / ID'],
  all: ['全部字段', 'All fields', '全項目'],
  missing: ['缺少字段', 'Missing field', '不足項目'],
  field: ['字段', 'Field', '項目'],
  value: ['数值', 'Value', '値'],
  checked: ['核对日期', 'Checked on', '確認日'],
  evidence: ['证据原文', 'Evidence', '根拠'],
  source: ['来源网址', 'Source URL', '出典URL'],
  preview: ['预览变更', 'Preview changes', '変更を確認'],
  publish: ['发布预览版本', 'Publish preview', 'プレビュー版を公開'],
  revision: ['当前修订', 'Revision', '現行版'],
  changes: ['字段变更', 'Changed fields', '変更項目'],
  conflicts: ['待解决冲突', 'Unresolved conflicts', '要確認'],
  test: ['试生成棋盘', 'Sample board', '試作盤面'],
  versions: ['已发布版本', 'Releases', '公開履歴'],
  activate: ['切换到此版本', 'Activate edition', 'この版に切替'],
  manual: ['人工保护', 'Manual lock', '手動保護'],
  alias: ['队名 / 位置别名', 'Team / role aliases', 'チーム・役割の別名'],
  image: ['上传头像', 'Upload portrait', '選手画像を登録'],
  choose: ['选择字段或输入新字段', 'Select or enter a field', '項目を選択または入力'],
  people: ['可用选手', 'Eligible players', '対象選手'],
  before: ['仅显示早于此日核对的资料', 'Reviewed before', 'この日以前に確認'],
  pending: ['待发布', 'Pending publication', '公開待ち'],
  archive: ['资料文件', 'Edition file', '資料ファイル'],
  picks: ['可接受的选手', 'Accepted players', '正解選手'],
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
const fieldGroups: Record<string, string[]> = {
  top: ['年度排名', 'Annual rankings', '年間順位'],
  role: ['选手位置', 'Player roles', '役割'],
  maps: ['生涯地图数', 'Career maps', '通算マップ数'],
  rating: ['生涯 Rating', 'Career rating', '通算 Rating'],
  cs2Maps: ['CS2 地图数', 'CS2 maps', 'CS2 マップ数'],
  cs2Rating: ['CS2 Rating', 'CS2 rating', 'CS2 Rating'],
  earnings: ['生涯奖金', 'Career earnings', '通算賞金'],
  prize: ['赛事奖金记录', 'Event prizes', '大会賞金'],
  qual: ['已核实的门槛资格', 'Verified thresholds', '確認済みの条件'],
};
const empty = (): Edition => ({ format: 1, players: [], teamAliases: {} });
export default function Admin() {
  const { i18n, t } = useTranslation(),
    n = i18n.language.startsWith('zh') ? 0 : i18n.language.startsWith('ja') ? 2 : 1,
    L = (k: string) => copy[k][n];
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
        <button className="btn" onClick={() => act(load)}>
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
          {Object.entries(fieldGroups).map(
            ([key, label]) => (
              <div key={key}>
                <dt>{label[n]}</dt>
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
      <button className="btn" disabled={busy} onClick={() => act(() => inspect(patch ?? empty(), manual))}>{L('test')}</button>
      </Panel>
      </>}
      {err && <p role="alert">{err}</p>}
      {tool === 'releases' && <fieldset disabled={busy}>
        <legend>{L('archive')}</legend>
        <button className="btn" onClick={exportFile}>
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
            {Object.entries(fieldGroups).map(([key, label]) => (
              <option key={key} value={key}>{label[n]}</option>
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
                <button className="btn btn-sm" key={x.key} title={x.evidence} onClick={() => setF({ ...x })}>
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
              <button className="btn">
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
