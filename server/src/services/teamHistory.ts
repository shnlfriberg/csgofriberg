import type { Career } from '../card-link/careers';
import { HttpError } from '../middleware/common';

export const MAX_TEAM_HISTORY_ITEMS = 50;
export const MAX_TEAM_HISTORY_NAME_LENGTH = 64;

export function normalizeTeamHistory(value: unknown): string[] {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((team): team is string => typeof team === 'string')
    .map((team) => team.trim())
    .filter(Boolean)
    .slice(0, MAX_TEAM_HISTORY_ITEMS);
}

export function serializeTeamHistory(value: unknown): string {
  return JSON.stringify(normalizeTeamHistory(value));
}


const key = (name: string) => name.trim().normalize('NFKC').toLowerCase();
type Tenure = Career['tenures'][number];
const playing = (t: Tenure) => ['active', 'loan', 'trial', 'standin'].includes(t.status);
const ongoing = (t: Tenure) => /\bpresent\b/i.test(t.rawDates);
export const playsFor = (career: Career, team: string) => career.tenures.some(t =>
  playing(t) && ongoing(t) && key(t.team) === key(team));

// Keep the supplied order and restore missing occurrences near the next shared
// club. A sparse export must not erase a return to a previously visited club.
export function retainHistory(incoming: string[], previous: string[]): string[] {
  const result = [...incoming];
  const available = new Map<string, number>();
  for (const team of incoming) available.set(key(team), (available.get(key(team)) ?? 0) + 1);
  let cursor = 0;
  for (const team of previous) {
    const name = key(team);
    const remaining = available.get(name) ?? 0;
    if (remaining) {
      available.set(name, remaining - 1);
      const anchor = result.findIndex((t, i) => i >= cursor && key(t) === name);
      if (anchor >= 0) cursor = anchor + 1;
    } else {
      result.splice(cursor++, 0, team);
    }
  }
  if (result.length > MAX_TEAM_HISTORY_ITEMS) throw new HttpError(400, 'VALIDATION_FAILED');
  return result;
}

// Only a playing spell that actually ended (or a roster change away from an
// observed playing spell) can supply a former team. Staff/bench rows alone
// cannot establish that the person played there.
export function recordDepartures(history: string[], before: Career, after: Career, departedTeam?: string): string[] {
  const clubs = new Set<string>();
  for (const t of before.tenures) {
    if (!playing(t) || !ongoing(t)) continue;
    if ((departedTeam && key(t.team) === key(departedTeam)) || after.tenures.some(u =>
      playing(u) && !ongoing(u) && u.end && u.teamId === t.teamId && u.game === t.game && u.start === t.start))
      clubs.add(key(t.team));
  }
  for (const bench of after.tenures) {
    if (bench.status === 'inactive' && ongoing(bench) && bench.start && after.tenures.some(t =>
      playing(t) && t.teamId === bench.teamId && !ongoing(t) && t.end === bench.start))
      clubs.add(key(bench.team));
  }
  const spells = after.tenures.filter(t => clubs.has(key(t.team)) && playing(t) &&
    (!ongoing(t) || (departedTeam && key(t.team) === key(departedTeam))));
  // The same club can appear in both games or under multiple playing roles.
  // Append missing occurrences for distinct spells, in source order.
  const ended = spells.filter((t, i) => !spells.slice(0, i).some(u => u.teamId === t.teamId &&
    (u.start && u.start === t.start || u.end && u.end === t.start))).map(t => t.team)
    .filter(t => t.length <= MAX_TEAM_HISTORY_NAME_LENGTH);
  // Place newly ended spells after the existing history.
  const result = [...history];
  for (const team of new Set(ended)) {
    const missing = ended.filter(t => key(t) === key(team)).length - result.filter(t => key(t) === key(team)).length;
    for (let i = 0; i < missing; i++) result.push(team);
  }
  if (result.length > MAX_TEAM_HISTORY_ITEMS) throw new HttpError(400, 'VALIDATION_FAILED');
  return result;
}
