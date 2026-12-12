import type { Knex } from 'knex';
import { db } from '../db/knex';
import { onPlayerListChanged } from './playerCache';

const historic: Record<string,string[]> = {
  '19698':['pasha'], '19695':['olofm'], '47785':['Magiskb0Y'], '19681':['NBK'],
  '35647':['kNg'], '39409':['huNter'],
};
const key = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/[\s_-]+/g,'');

const IDENTITIES_CACHE_TTL_MS = 30_000;
type PlayerIdentitiesIndex = {
  canonical: (id: number) => number | undefined;
  resolve: (name: string, wiki?: number) => number | undefined;
  champions: Set<number>;
  aliases: (id: number) => number[];
};
const identitiesCache = new Map<boolean, { value: PlayerIdentitiesIndex; expiresAt: number }>();
const identitiesInFlight = new Map<boolean, Promise<PlayerIdentitiesIndex>>();

export function invalidatePlayerIdentitiesCache(): void {
  identitiesCache.clear();
  identitiesInFlight.clear();
}

onPlayerListChanged(invalidatePlayerIdentitiesCache);

async function loadPlayerIdentities(k: Knex, includeApprovedAliases: boolean): Promise<PlayerIdentitiesIndex> {
  const rows = await k('players as p').leftJoin('card_career_tenures as t',function () {
    this.on('t.player_id','p.id').andOnVal('t.ordinal','=',0);
  }).orderBy('p.is_enabled','desc').orderBy('p.id')
    .select('p.id','p.nickname','p.major_championships','t.person_key');
  const aliasesById = new Map<number, string[]>();
  if (includeApprovedAliases) {
    // Import time only. New decks store the resolved IDs and gameplay uses the compact projection.
    for (const row of await k('card_careers').select('player_id', 'payload')) {
      const career = JSON.parse(row.payload);
      if (career.aliases?.length) aliasesById.set(Number(row.player_id), career.aliases);
    }
  }
  const representative = new Map<string,number>();
  const personById = new Map<number,string>();
  const names = new Map<string,Set<string>>();
  const champions = new Set<number>();
  for (const r of rows) {
    const id=Number(r.id), person=String(r.person_key ?? 'player:'+id);
    if (!representative.has(person)) {
      representative.set(person,id);
      if (Number(r.major_championships)>0) champions.add(id);
    }
    personById.set(id,person);
    const aliases = person.startsWith('liquipedia:counterstrike:') ? historic[person.split(':')[2]] ?? [] : [];
    for (const spelling of [r.nickname, r.nickname.split(/[（(]/)[0], ...aliases, ...(aliasesById.get(id) ?? [])]) {
      const n=key(spelling);
      if (!names.has(n)) names.set(n,new Set());
      names.get(n)!.add(person);
    }
  }
  const canonical = (id:number) => representative.get(personById.get(id) ?? '');
  function resolve(name:string, wiki?:number) {
    const options=names.get(key(name));
    if (!options) return undefined;
    const person=wiki ? 'liquipedia:counterstrike:'+wiki : options.size===1 ? [...options][0] : '';
    return options.has(person) ? representative.get(person) : undefined;
  }
  return {canonical,resolve,champions,aliases:(id:number) => [...personById.keys()].filter(other=>canonical(other)===canonical(id))};
}

export async function playerIdentities(k: Knex, includeApprovedAliases = false): Promise<PlayerIdentitiesIndex> {
  if (process.env.NODE_ENV === 'test' || k !== db) {
    return loadPlayerIdentities(k, includeApprovedAliases);
  }
  const now = Date.now();
  const hit = identitiesCache.get(includeApprovedAliases);
  if (hit && hit.expiresAt > now) return hit.value;
  const pending = identitiesInFlight.get(includeApprovedAliases);
  if (pending) return pending;
  const load = loadPlayerIdentities(k, includeApprovedAliases)
    .then((value) => {
      identitiesCache.set(includeApprovedAliases, { value, expiresAt: Date.now() + IDENTITIES_CACHE_TTL_MS });
      return value;
    })
    .finally(() => {
      if (identitiesInFlight.get(includeApprovedAliases) === load) {
        identitiesInFlight.delete(includeApprovedAliases);
      }
    });
  identitiesInFlight.set(includeApprovedAliases, load);
  return load;
}
