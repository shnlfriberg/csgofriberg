import type { Knex } from 'knex';
import { randomInt } from 'node:crypto';
import { db } from '../../../server/src/db/knex';
import { readEdition, readGridPlayers, type Reason } from '../../../server/src/services/gridRosterSource';
import { fingerprint, lockRow, onCommit } from '../../../server/src/db/transaction';
import { HttpError } from '../../../server/src/middleware/common';

export const MIN_PEOPLE = 30;
export interface Person {
  key: string;
  ids: number[];
  names: string[];
  facts: Record<string, Reason>;
}
export interface Topic {
  key: string;
  family: string;
  atoms: string[];
  members: string[];
  enabled: boolean;
}
export interface Decision {
  person: string;
  field: 'champion' | 'appearances';
  playerId: number;
  note: string;
}
export interface Options {
  disabled: string[];
  decisions: Decision[];
}
export interface Catalog {
  source: string | null;
  people: Person[];
  topics: Topic[];
  conflicts: { person: string; field: string; values: { id: number; value: number }[] }[];
  options: Options;
}
export const defaults: Options = { disabled: [], decisions: [] };
const nordic = new Set(['丹麦', '瑞典', '芬兰', '冰岛', '挪威']);
const teams = [
  'Cloud9',
  'G2',
  'MOUZ',
  'fnatic',
  'HEROIC',
  'Ninjas in Pyjamas',
  'Complexity',
  'Liquid',
  'Team Dignitas',
  'Astralis',
  'Natus Vincere',
  'FaZe',
  'Vitality',
  'TYLOO',
  'Spirit',
  'Virtus.pro',
];
const pairs: Record<string, string[]> = {
  champion: ['top20', 'rankYears:2', 'region:欧洲'],
  'major:3': [
    'role:awper',
    'role:igl',
    'role:entry',
    'country:丹麦',
    'country:巴西',
    'region:南美洲',
    'region:北美洲',
    'nordic',
  ],
  'major:5': ['role:awper', 'role:igl', 'role:entry', 'top20', 'nordic'],
  'major:8': ['role:igl', 'rankYears:2'],
  'major:10': ['top20', 'rankYears:2'],
  top20: ['role:awper', 'nordic'],
};
export async function buildCatalog(k: Knex, options: Options): Promise<Catalog> {
  const { version: source } = await k('grid_catalog').where({ id: 1 }).first('version');
  const edition = await readEdition(k, source);
  const rows = await readGridPlayers(k, edition, 'normal');
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    groups.set(r.personKey, [...(groups.get(r.personKey) ?? []), r]);
  }
  const people: Person[] = [],
    conflicts: Catalog['conflicts'] = [];
  for (const [key, records] of groups) {
    const person: Person = {
      key,
      ids: records.map((r) => Number(r.id)),
      names: records.map((r) => r.nickname),
      facts: {},
    };
    const put = (atom: string, value: string | number, source?: string) => {
      person.facts[atom] = { value, ...(source ? { source } : {}) };
    };
    const years = new Map<number, Reason>();
    for (const r of records) {
      const country = r.country;
      if (country) put('country:' + country, country);
      if (nordic.has(country)) put('nordic', country);
      const region =
        ({ 北美: '北美洲', 南美: '南美洲', 亚洲: '亚太' } as Record<string, string>)[r.region] ?? r.region;
      put('region:' + region, region);
      for (const [name, reason] of r.teams) person.facts['team:' + name] = reason;
      for (const [role, reason] of r.roles) person.facts['role:' + role] = reason;
      for (const f of r.facts.values()) {
        if (f.key.startsWith('top:')) {
          const year = Number(f.key.slice(4));
          years.set(year, { value: f.evidence, source: f.source });
          put('top20', f.evidence, f.source);
          if (f.value <= 10) put('top10', f.evidence, f.source);
        }
      }
    }
    for (const [field, column] of [
      ['champion', 'major_championships'],
      ['appearances', 'major_appearances'],
    ] as const) {
      const values = records.map((r) => ({ id: Number(r.id), value: Number(r[column]) }));
      const disputed = new Set(values.map((v) => v.value)).size > 1;
      const decision = options.decisions.find((d) => d.person === key && d.field === field);
      const selected = values.find((v) => v.id === decision?.playerId);
      if (disputed) conflicts.push({ person: key, field, values });
      // Undisputed thresholds remain provable even if two aliases report different totals.
      const value = selected?.value ?? Math.min(...values.map((v) => v.value));
      if (field === 'champion' && value > 0) put('champion', value);
      if (field === 'appearances')
        for (const n of [3, 5, 8, 10, 12]) if (value >= n) put('major:' + n, value);
    }
    const evidence = [...years]
      .sort(([a], [b]) => a - b)
      .map(([year, v]) => ({ label: year + ' · ' + v.value, source: v.source! }));
    for (const [atom, yes] of [
      ['rankYears:2', years.size >= 2],
      ['rankYears:3', years.size >= 3],
      ['consecutive', [...years.keys()].some((y) => years.has(y + 1))],
      ...[
        [2013, 2016],
        [2017, 2019],
        [2020, 2022],
        [2023, 2025],
      ].map(([a, b]) => ['era:' + a + '-' + b, [...years.keys()].some((y) => y >= a && y <= b)]),
    ] as [string, boolean][])
      if (yes) person.facts[atom] = { value: years.size, evidence };
    people.push(person);
  }
  const topics: Topic[] = [],
    seen = new Set<string>();
  function add(family: string, ...atoms: string[]) {
    const key = atoms.join('&'),
      members = people.filter((p) => atoms.every((a) => p.facts[a])).map((p) => p.key);
    const sig = fingerprint(members);
    const narrows =
      atoms.length === 1 || atoms.every((a) => people.filter((p) => p.facts[a]).length > members.length);
    const eligible =
      narrows && !seen.has(sig) && members.length >= MIN_PEOPLE && !options.disabled.includes(key);
    if (eligible) seen.add(sig);
    topics.push({ key, family, atoms, members, enabled: eligible });
  }
  const countries = new Set(rows.map((r) => r.country).filter(Boolean));
  for (const c of [...countries].sort()) add('country', 'country:' + c);
  for (const r of ['北美洲', '南美洲', '欧洲', '独联体', '亚太', '大洋洲']) add('region', 'region:' + r);
  add('region', 'nordic');
  for (const t of teams) add('team', 'team:' + t);
  for (const r of ['awper', 'igl', 'entry', 'lurker', 'support', 'rifler']) add('role', 'role:' + r);
  for (const a of ['champion', ...[3, 5, 8, 10, 12].map((n) => 'major:' + n)]) add('major', a);
  for (const a of [
    'top10',
    'top20',
    'rankYears:2',
    'rankYears:3',
    'consecutive',
    'era:2013-2016',
    'era:2017-2019',
    'era:2020-2022',
    'era:2023-2025',
  ])
    add('rank', a);
  for (const [a, bs] of Object.entries(pairs)) for (const b of bs) add('compound', a, b);
  return { source, people, topics, conflicts, options };
}
export async function publish(k: Knex, edition: Catalog, actor: string, expected: number) {
  const ptr = await lockRow(k as Knex.Transaction, 'chain_catalog', { id: 1 });
  if (ptr.revision !== expected) throw new HttpError(409, 'STALE_ROUND');
  const version = fingerprint(edition);
  if (version !== ptr.version) {
    await k('chain_editions')
      .insert({ version, payload: JSON.stringify(edition), actor, created_at: Date.now() })
      .onConflict('version')
      .ignore();
    await k('chain_publications').insert({ revision: expected + 1, version, actor, created_at: Date.now() });
    await k('chain_catalog')
      .where({ id: 1 })
      .update({ version, revision: expected + 1 });
  }
  return version;
}
const CATALOG_CACHE_MAX = 4;
const chainCatalogCache = new Map<string, Catalog>();
function touchCatalogCache(version: string, catalog: Catalog): Catalog {
  chainCatalogCache.delete(version);
  chainCatalogCache.set(version, catalog);
  while (chainCatalogCache.size > CATALOG_CACHE_MAX) {
    chainCatalogCache.delete(chainCatalogCache.keys().next().value!);
  }
  return catalog;
}
export async function readCatalog(k: Knex, version: string): Promise<Catalog> {
  const hit = chainCatalogCache.get(version);
  if (hit) return touchCatalogCache(version, hit);
  const row = await k('chain_editions').where({ version }).first('payload');
  if (!row) throw new HttpError(404, 'NOT_FOUND');
  const catalog = JSON.parse(row.payload) as Catalog;
  if (k === db) {
    touchCatalogCache(version, catalog);
  } else {
    onCommit(k as Knex.Transaction, () => touchCatalogCache(version, catalog));
  }
  return catalog;
}
export function drawTopic(pool: Topic[], recent: Set<string>, lastFamily?: string) {
  if (!pool.length) throw new HttpError(503, 'CHAIN_NO_TOPIC');
  const fresh = pool.filter((t) => !recent.has(t.key));
  let choices = fresh.length ? fresh : pool;
  const varied = choices.filter((t) => t.family !== lastFamily);
  if (varied.length) choices = varied;
  const compound = randomInt(4) === 0;
  const part = choices.filter((t) => (t.family === 'compound') === compound);
  if (part.length) choices = part;
  const families = [...new Set(choices.map((t) => t.family))];
  const family = families[randomInt(families.length)];
  choices = choices.filter((t) => t.family === family);
  return choices[randomInt(choices.length)];
}
