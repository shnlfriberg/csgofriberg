import type { Career } from './careers';
import { shanghaiDay } from '../services/shanghaiDay';
import { mergeCareer, sourceData } from './careerSync';

interface Observation {
  observedAt: string;
  sourceRevision: string;
  ordinals: number[];
}

function nextDay(day: string) {
  return new Date(Date.parse(day + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
}

// Observations extend only the parser's open boundary. A corrected start, role,
// team, manual end, or missing spell cannot be inferred from a successful fetch.
export function observedSpells(old: Career, fresh: Career): Observation | null {
  if (old.locked || old.personKey !== fresh.personKey || old.page !== fresh.page ||
      fresh.aliases.some(name => !old.aliases.includes(name)) ||
      fresh.observedAt < old.observedAt || fresh.observedAt > shanghaiDay()) return null;
  const end = nextDay(fresh.observedAt);
  const merged = mergeCareer(old, fresh, false);
  if (merged.conflict || merged.career.tenures.length !== old.tenures.length) return null;
  for (const [i,t] of merged.career.tenures.entries()) {
    const previous = old.tenures[i];
    if (JSON.stringify(sourceData(previous)) === JSON.stringify(sourceData(t))) continue;
    if (t.end !== end || !previous.end || previous.end > end || !/\bpresent\b/i.test(t.rawDates) ||
        JSON.stringify(sourceData(previous)) !== JSON.stringify({...sourceData(t), end:previous.end})) return null;
  }
  const key = (t: Career['tenures'][number]) => JSON.stringify({ ...sourceData(t), end: null });
  const incoming = new Map<string, number>();
  for (const t of fresh.tenures) {
    if (t.end === end && /\bpresent\b/i.test(t.rawDates)) incoming.set(key(t), (incoming.get(key(t)) ?? 0) + 1);
  }
  const ordinals: number[] = [];
  for (const [i,t] of old.tenures.entries()) {
    if (t.status === 'staff' || t.status === 'unknown' || t.manual?.fields.includes('end') ||
        !t.end || t.end >= end || !/\bpresent\b/i.test(t.rawDates)) continue;
    const baseline = t.sourceSnapshot ?? t;
    if (baseline.end !== nextDay(old.observedAt)) continue;
    const id = key(baseline);
    if (incoming.get(id) !== 1) continue;
    if (old.tenures.some((other,j) => j !== i && key(other.sourceSnapshot ?? other) === id)) continue;
    ordinals.push(i);
  }
  return ordinals.length ? { observedAt: fresh.observedAt, sourceRevision: fresh.sourceRevision, ordinals } : null;
}

export function withObservation(career: Career, observation?: string | null): Career {
  if (!observation) return career;
  const proof: Observation = JSON.parse(observation);
  const ordinals = new Set(proof.ordinals);
  const end = nextDay(proof.observedAt);
  return { ...career, tenures: career.tenures.map((t,i) => ordinals.has(i) ? { ...t,end } : t) };
}
