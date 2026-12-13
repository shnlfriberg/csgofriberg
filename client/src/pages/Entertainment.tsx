import { useEffect, useState } from 'react';
import { api } from '../api/client';
import CardLinkIcon from '../components/CardLinkIcon';
import { Link2, Grid3X3, MapPin, Soup, ListOrdered, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import Page from '../components/Page';
import MenuCard from '../components/MenuCard';
import { getEntertainmentModes, type EntertainmentIconKey } from '../modes/registry';
import '../styles/location.css';

const ENTERTAINMENT_ICONS: Record<EntertainmentIconKey, LucideIcon> = {
  'list-ordered': ListOrdered,
  'map-pin': MapPin,
  soup: Soup,
  'card-link': CardLinkIcon,
  'link-2': Link2,
  'grid-3x3': Grid3X3,
};

export default function Entertainment() {
  const { t } = useTranslation();
  const [showTimeline, setShowTimeline] = useState(true);
  useEffect(() => {
    let active = true;
    api.get('/timeline-sort/info').then((r) => {
      if (active) setShowTimeline(r.data?.entry !== false);
    }).catch(() => {});
    return () => { active = false; };
  }, []);
  const modes = getEntertainmentModes().filter(
    ({ entertainmentCard }) => entertainmentCard.availabilityKey !== 'timeline' || showTimeline
  );
  return <Page title={t('location.entertainment')} className="ent-page entertainment-page">
    <p className="muted single-lobby-subtitle">{t('location.entertainmentHeroSubtitle')}</p>
    <div className="menu-grid ent-menu-grid">
      {modes.map(({ entertainmentCard }) => {
        const Icon = ENTERTAINMENT_ICONS[entertainmentCard.icon];
        return (
          <MenuCard
            key={entertainmentCard.path}
            to={entertainmentCard.path}
            className="location-mode-card"
            icon={<Icon size={22} />}
            label={t(entertainmentCard.titleKey)}
            description={t(entertainmentCard.descKey)}
            color={entertainmentCard.accent ?? '#ba95ed'}
          />
        );
      })}
    </div>
  </Page>;
}
