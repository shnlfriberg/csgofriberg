export const GRID_ROLES = ['rifler', 'awper', 'igl', 'entry', 'lurker', 'support', 'coach'] as const;
export type GridRole = (typeof GRID_ROLES)[number];

// Old puzzle headers still need their original label, even for retired categories.
const spellings: Record<string, string[]> = {
  rifler: ['rifle'],
  awper: ['awp', 'sniper'],
  'primary-awper': ['main-awp', 'main-awper', 'primary-awp'],
  'secondary-awper': ['second-awp', 'second-awper', 'secondary-awp'],
  igl: ['in-game-leader', 'ingame-leader'],
  'igl-awper': ['awping-igl', 'igl-awp'],
  entry: ['entry-fragger', 'entryfragger'],
  lurker: ['lurk'],
  support: ['supporter', 'support-player'],
  anchor: ['site-anchor'],
  coach: ['head-coach'],
  'assistant-coach': [],
};

const roleKeys = new Map<string, string>();
for (const [key, aliases] of Object.entries(spellings)) {
  for (const spelling of [key, ...aliases]) roleKeys.set(spelling, key);
}

export function playerRoleKey(role: string) {
  return roleKeys.get(role.normalize('NFKC').trim().toLowerCase().replace(/[\s_-]+/g, '-'));
}

export function gridRoleTargets(raw: string, aliases?: Record<string, string>): readonly GridRole[] {
  const role = playerRoleKey(raw) ?? (aliases && Object.hasOwn(aliases, raw) && playerRoleKey(aliases[raw]));
  if (role === 'primary-awper' || role === 'secondary-awper') return ['awper'];
  if (role === 'igl-awper') return ['igl', 'awper'];
  return GRID_ROLES.filter((r) => r === role);
}

// The master directory also uses "Coach" for assistants and analysts. Only a
// documented coaching role qualifies for this clue.
export function gridBaseRole(raw: string) {
  const role = playerRoleKey(raw);
  return role === 'rifler' || role === 'awper' ? role : undefined;
}

export function gridRoleFacts<F extends { key: string; value: number; withdrawn?: boolean; manual?: boolean }>(
  facts: readonly F[],
  aliases?: Record<string, string>,
) {
  const result = new Map<GridRole, F>();
  const removed = new Set<GridRole>();
  for (const fact of facts) {
    if (!fact.key.startsWith('role:')) continue;
    const raw = fact.key.slice(5);
    for (const role of gridRoleTargets(raw, aliases)) {
      if (fact.withdrawn || !fact.value) {
        // An explicit edit can remove one half of an old combined role.
        if (raw === role && fact.manual) removed.add(role);
      } else if (raw === role || !result.has(role)) result.set(role, fact);
    }
  }
  for (const role of removed) result.delete(role);
  return result;
}
