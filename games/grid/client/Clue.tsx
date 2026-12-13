import {
  Crosshair,
  Headset,
  Footprints,
  Anchor,
  Zap,
  Handshake,
  Focus,
  ScanLine,
  Banknote,
  ChartNoAxesCombined,
  Flag,
  Gauge,
  Grid3X3,
  Hourglass,
  Map,
  Medal,
  Trophy,
  Users,
} from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { countryFlagCode, countryLabel } from '../../../client/src/utils/playerGeography';
import { playerRoleKey, playerRoleLabel } from '../../../client/src/utils/playerRoles';
import type { Header } from './types';
export function clue(t: TFunction, h: Header, short = false) {
  let v = h.value;
  if (h.kind === 'top' && v === '1') return t('grid.topFirst');
  if (h.kind === 'country') v = countryLabel(t, v);
  if (h.kind === 'role') v = playerRoleLabel(v, t);
  if (h.kind === 'earnings') v = Number(v).toLocaleString('en-US');
  return short && (h.kind === 'country' || h.kind === 'role') ? v : t('grid.' + h.kind, { v });
}
export function help(t: TFunction, h: Header) {
  if (h.kind === 'top') return t('grid.topHelp', { v: h.value });
  const key =
    h.kind === 'team'
      ? 'teamHelp'
      : h.kind === 'earnings'
        ? 'earnHelp'
        : h.kind.startsWith('cs2')
          ? 'cs2Help'
          : h.kind.startsWith('rating')
            ? 'ratingHelp'
            : '';
  return key ? t('grid.' + key) : '';
}
function TeamMark({ image }: { image?: string }) {
  const [failed, setFailed] = useState(false);
  if (!image || failed) return <span className="grid-team-flag" aria-hidden="true">🚩</span>;
  return <img src={'/api/grid/media/' + image} alt="" width={28} height={28} loading="lazy" decoding="async" onError={() => setFailed(true)} />;
}

export function Clue({ h, onClick }: { h: Header; onClick: () => void }) {
  const { t } = useTranslation();
  const Icon =
    {
      country: Flag,
      role:
        {
          igl: Headset,
          awper: Crosshair,
          'primary-awper': Crosshair,
          rifler: Focus,
          lurker: Footprints,
          anchor: Anchor,
          entry: Zap,
          support: Handshake,
          'secondary-awper': ScanLine,
        }[playerRoleKey(h.value) ?? ''] ?? Users,
      top: ChartNoAxesCombined,
      major: Trophy,
      appearances: Medal,
      earnings: Banknote,
      maps: Map,
      retired: Hourglass,
    }[h.kind] ?? (/rating|cs2/.test(h.kind) ? Gauge : Grid3X3);
  const flagCode = h.kind === 'country' ? countryFlagCode(h.value) : undefined;
  return (
    <button
      type="button"
      className="grid-clue"
      onClick={onClick}
      aria-label={clue(t, h)}
      title={[clue(t, h), help(t, h)].filter(Boolean).join(' · ')}
    >
      {h.kind === 'team' ? (
        <TeamMark key={h.image} image={h.image} />
      ) : h.image && h.kind !== 'country' ? (
        <img alt="" src={'/api/grid/media/' + h.image} width={28} height={28} loading="lazy" decoding="async" />
      ) : flagCode ? (
        <img alt="" src={'/grid-flags/' + flagCode + '.png'} width={28} height={20} loading="lazy" decoding="async" />
      ) : (
        <Icon aria-hidden="true" size={21} />
      )}
      <span>{clue(t, h, true)}</span>
    </button>
  );
}
