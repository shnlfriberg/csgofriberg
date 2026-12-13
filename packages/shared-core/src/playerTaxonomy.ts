export const GRID_ROLES = ['rifler', 'awper', 'igl', 'entry', 'lurker', 'support', 'coach'] as const;
export type GridRole = (typeof GRID_ROLES)[number];
export type GridRoleKey = GridRole;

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

const chinaNames = new Set([
  '中国',
  '中國',
  '中华人民共和国',
  '中華人民共和國',
  '中国大陆',
  '中國大陸',
  '中国内地',
  '中國內地',
  'cn',
  'chn',
  'china',
  'pr china',
  "people's republic of china",
  'mainland china',
  '🇨🇳',
  '中国香港',
  '中國香港',
  '中国香港地区',
  '中國香港地區',
  '中国香港特别行政区',
  '中國香港特別行政區',
  '香港',
  '香港地区',
  '香港地區',
  '香港特别行政区',
  '香港特別行政區',
  'hk',
  'hkg',
  'hong kong',
  'hongkong',
  'hong kong sar',
  'hong kong china',
  'hong kong sar china',
  'china hong kong',
  'hong kong special administrative region',
  '🇭🇰',
  '中国台湾',
  '中國台灣',
  '中國臺灣',
  '中国台湾地区',
  '中國台灣地區',
  '中國臺灣地區',
  '台湾',
  '台灣',
  '臺灣',
  '台湾地区',
  '台灣地區',
  '臺灣地區',
  '中华台北',
  '中華台北',
  '中国台北',
  '中國台北',
  'tw',
  'twn',
  'tpe',
  'taiwan',
  'chinese taipei',
  'taiwan china',
  'china taiwan',
  'taiwan province of china',
  '🇹🇼',
]);

export function playerNationality(value: string): string {
  const raw = value.trim();
  const key = raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[,()_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return chinaNames.has(key) || chinaNames.has(key.replace(/\s+/g, '')) ? '中国' : raw;
}
