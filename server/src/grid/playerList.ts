import { db } from '../db/knex';
import { HttpError } from '../middleware/common';
import { readEdition, type FrozenRoster } from './catalog';

// Retain only public picker fields from immutable snapshots. The clue evidence can be large.
const snapshots = new Map<string, Map<number, FrozenRoster['people'][number]>>();
async function snapshot(hash: string) {
  const cached = snapshots.get(hash);
  if (cached) return cached;
  const row = await db('grid_rosters').where({ hash }).first('payload');
  if (!row) throw new HttpError(404, 'NOT_FOUND');
  const roster: FrozenRoster = JSON.parse(row.payload);
  const players = new Map(roster.people.map(p => [p.id, p]));
  if (snapshots.size >= 8) snapshots.delete(snapshots.keys().next().value!);
  snapshots.set(hash, players);
  return players;
}

let current: { version: string | null; photos: Map<number, string> } | undefined;
async function publishedPhotos() {
  const { version } = await db('grid_catalog').where({ id: 1 }).first('version');
  if (current && current.version === version) return current;
  const edition = await readEdition(db, version);
  const photos = new Map<number, string>();
  for (const p of edition.players) if (p.portrait) photos.set(p.id, p.portrait);
  current = { version, photos };
  return current;
}

export async function gridPlayerList(hash: string) {
  const [players, latest] = await Promise.all([snapshot(hash), publishedPhotos()]);
  return {
    version: hash + '-' + (latest.version ?? '0'),
    players: Array.from(players.values(), p => ({
      id: p.id, nickname: p.nickname, hasPhoto: Boolean(p.portrait || latest.photos.has(p.id)),
    })),
  };
}

export async function playerPhoto(id: number, hash?: string) {
  if (hash) {
    const player = (await snapshot(hash)).get(id);
    if (!player) throw new HttpError(404, 'NOT_FOUND');
    if (player.portrait) return player.portrait;
  }
  const photo = (await publishedPhotos()).photos.get(id);
  if (!photo) throw new HttpError(404, 'NOT_FOUND');
  return photo;
}
