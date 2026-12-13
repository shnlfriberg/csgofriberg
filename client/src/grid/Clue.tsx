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
import { playerNationality } from '@friberg/shared-core';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { countryLabel } from '../utils/playerGeography';
import { playerRoleKey, playerRoleLabel } from '../utils/playerRoles';
import type { Header } from './types';
const flags: Record<string, string> = {
  阿根廷: 'ar',
  阿塞拜疆: 'az',
  爱沙尼亚: 'ee',
  澳大利亚: 'au',
  巴西: 'br',
  白俄罗斯: 'by',
  保加利亚: 'bg',
  北马其顿: 'mk',
  比利时: 'be',
  波黑: 'ba',
  波兰: 'pl',
  丹麦: 'dk',
  德国: 'de',
  俄罗斯: 'ru',
  法国: 'fr',
  芬兰: 'fi',
  哈萨克斯坦: 'kz',
  荷兰: 'nl',
  黑山: 'me',
  加拿大: 'ca',
  捷克: 'cz',
  拉脱维亚: 'lv',
  立陶宛: 'lt',
  罗马尼亚: 'ro',
  马来西亚: 'my',
  美国: 'us',
  蒙古: 'mn',
  南非: 'za',
  挪威: 'no',
  葡萄牙: 'pt',
  瑞典: 'se',
  瑞士: 'ch',
  塞尔维亚: 'rs',
  塞尔维亚科索沃: 'xk',
  斯洛伐克: 'sk',
  土耳其: 'tr',
  危地马拉: 'gt',
  乌克兰: 'ua',
  乌拉圭: 'uy',
  乌兹别克斯坦: 'uz',
  西班牙: 'es',
  新西兰: 'nz',
  匈牙利: 'hu',
  以色列: 'il',
  印度: 'in',
  印度尼西亚: 'id',
  英国: 'gb',
  约旦: 'jo',
  智利: 'cl',
  中国: 'cn',
};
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
  return (
    <button
      className="grid-clue"
      onClick={onClick}
      aria-label={clue(t, h)}
      title={[clue(t, h), help(t, h)].filter(Boolean).join(' · ')}
    >
      {h.kind === 'team' ? (
        <TeamMark key={h.image} image={h.image} />
      ) : h.image && h.kind !== 'country' ? (
        <img alt="" src={'/api/grid/media/' + h.image} width={28} height={28} loading="lazy" decoding="async" />
      ) : h.kind === 'country' && flags[playerNationality(h.value)] ? (
        <img alt="" src={'/grid-flags/' + flags[playerNationality(h.value)] + '.png'} width={28} height={20} loading="lazy" decoding="async" />
      ) : (
        <Icon aria-hidden="true" size={21} />
      )}
      <span>{clue(t, h, true)}</span>
    </button>
  );
}
