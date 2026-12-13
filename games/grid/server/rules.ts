import { randomInt } from 'node:crypto';
import { HttpError } from '../../../server/src/middleware/common';

export type Difficulty = 'beginner' | 'normal';
export function gameSlot(owner: string, mode: string, day: string | null, difficulty: Difficulty) {
  const key = [owner, mode, day ?? ''].join('|');
  return difficulty === 'normal' ? key : key + '|' + difficulty;
}
export interface Person {
  id: number;
  nickname: string;
  portrait?: string;
}
export interface Header {
  kind: string;
  value: string;
  image?: string;
}
export interface Group {
  header: Header;
  members: Set<number>;
  known?: Set<number>;
}
export interface Puzzle {
  rule: 1;
  edition: string | null;
  headers: Header[];
  answers: number[][];
}
export interface Move {
  cell: number;
  playerId: number;
  correct: boolean;
  requestId: string;
}
export interface BoardRow {
  id: string;
  owner: string;
  difficulty: Difficulty;
  mode: 'practice' | 'daily';
  day: string | null;
  moves: string;
  puzzle: string;
  score: number;
  version: number;
  finished: boolean | number;
  expires_at?: number | string | null;
}
export const dayAt = (ms = Date.now()) => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
export const headerKey = (h: Header) => h.kind + '|' + h.value;
export const signature = (headers: Header[]) => headers.map(headerKey).sort().join('\n');
export function finalMoves(moves: Move[]) {
  const cells: Array<Move | null> = Array(9).fill(null);
  for (const move of moves) cells[move.cell] = move;
  return cells;
}
function sample<T>(items: readonly T[], draw: (limit: number) => number) {
  return items[draw(items.length)];
}
function pick(items: Group[], draw: (limit: number) => number) {
  const kinds = [...new Set(items.map((x) => x.header.kind))];
  const kind = sample(kinds, draw);
  return sample(
    items.filter((x) => x.header.kind === kind),
    draw,
  );
}
// One axis may list several nationalities, clubs or roles.
function canShareAxis(a: Group, b: Group) {
  return a.header.kind !== b.header.kind || ['team', 'country', 'role'].includes(a.header.kind);
}
function axisKind(h: Header) {
  switch (h.kind) {
    case 'ratingLow':
    case 'ratingHigh':
    case 'cs2Low':
    case 'cs2High': return 'rating';
    default: return h.kind;
  }
}
export function cluesCanCross(a: Header, b: Header) {
  // Each club records a separate membership. Thresholds and role labels are
  // different views of the same attribute, even if imported evidence overlaps.
  if (a.kind === 'team' && b.kind === 'team') return a.value !== b.value;
  return axisKind(a) !== axisKind(b);
}
function canCross(a: Group, b: Group) {
  if (!cluesCanCross(a.header, b.header)) return false;
  if (a.known && b.known) return false;
  if (a.known) return [...b.members].every((id) => a.known!.has(id));
  if (b.known) return [...a.members].every((id) => b.known!.has(id));
  return true;
}
export function generate(
  pool: Group[],
  edition: string | null,
  recent: string[] = [],
  draw: (limit: number) => number = randomInt,
): Puzzle {
  // Start some boards with a numeric row. Drawing three unrelated columns first would almost never
  // find the smaller, fully documented teams that can fairly cross a prize or map threshold.
  const sparse = pool.filter((g) => g.known);
  for (let attempt = 0; attempt < 160; attempt++) {
    if (pool.length < 6) break;
    const cols: Group[] = [];
    const anchor = sparse.length && draw(3) === 0 ? pick(sparse, draw) : undefined;
    let available = anchor
      ? pool.filter((g) => canCross(anchor, g) && [...g.members].some((id) => anchor.members.has(id)))
      : [...pool];
    while (cols.length < 3 && available.length) {
      const chosen = pick(available, draw);
      cols.push(chosen);
      available = available.filter((x) => x !== chosen && canShareAxis(x, chosen));
    }
    if (cols.length !== 3) continue;
    const intersections = new Map<Group, number[][]>();
    const candidates = pool.filter((row) => {
      if (cols.includes(row)) return false;
      // Sparse numeric sources may only cross a group whose entire membership has a verdict.
      if (cols.some((col) => !canCross(row, col))) return false;
      const cells = cols.map((col) => [...row.members].filter((id) => col.members.has(id)));
      // Each clue must eliminate at least one possible answer from the other clue's roster.
      if (
        cells.some((ids, i) => !ids.length || ids.length === Math.min(row.members.size, cols[i].members.size)) ||
        new Set(cells.map((ids) => ids.join(','))).size < 2
      )
        return false;
      intersections.set(row, cells);
      return true;
    });
    if (anchor && !candidates.includes(anchor)) continue;
    const rows: Group[] = anchor ? [anchor] : [];
    let remaining = anchor ? candidates.filter((g) => g.header.kind !== anchor.header.kind) : candidates;
    while (rows.length < 3 && remaining.length) {
      const r = pick(remaining, draw);
      rows.push(r);
      remaining = remaining.filter((x) => x !== r && canShareAxis(x, r));
    }
    if (rows.length !== 3) continue;
    if (anchor) {
      const slot = draw(3);
      [rows[0], rows[slot]] = [rows[slot], rows[0]];
    }
    const headers = [...cols, ...rows].map((x) => x.header);
    const answers = rows.flatMap((r) => intersections.get(r)!);
    if (new Set(answers.map((a) => a.join(','))).size < 6 || recent.includes(signature(headers))) continue;
    return { rule: 1, edition, headers, answers };
  }
  throw new HttpError(503, 'GRID_NO_PUZZLE');
}
