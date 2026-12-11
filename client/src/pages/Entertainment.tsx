import {useEffect,useState} from 'react';
import {api} from '../api/client';
import CardLinkIcon from '../components/CardLinkIcon';
import { Link2, Grid3X3, MapPin, Soup, ListOrdered } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import Page from '../components/Page';
import MenuCard from '../components/MenuCard';
import '../styles/location.css';
export default function Entertainment() {
  const { t } = useTranslation();
  const [showTimeline,setShowTimeline]=useState(true);
  useEffect(()=>{let active=true;api.get('/timeline-sort/info').then(r=>{if(active)setShowTimeline(r.data?.entry!==false);}).catch(()=>{});return()=>{active=false;};},[]);
  const items = [
    { path: '/entertainment/timeline-sort', icon: ListOrdered, title: 'timeline.title', description: 'timeline.intro', accent: '#94ad53' },
    { path: '/entertainment/location', icon: MapPin, title: 'location.title', description: 'location.subtitle', accent: '#ffb64e' },
    { path: '/turtle-soup', icon: Soup, title: 'soup.title', description: 'soup.description', accent: '#ba95ed' },
    { path: '/entertainment/card-link', icon: CardLinkIcon, title: 'card.title', description: 'card.description', accent: '#74e38f' },
    { path: '/entertainment/cs-chain', icon: Link2, title: 'chain.title', description: 'chain.intro', accent: '#85a454' },
    { path: '/entertainment/grid', icon: Grid3X3, title: 'grid.title', description: 'grid.intro', accent: '#72bed4' },
  ];
  return <Page title={t('location.entertainment')} className="ent-page entertainment-page">
    <p className="muted single-lobby-subtitle">{t('location.entertainmentHeroSubtitle')}</p>
    <div className="menu-grid ent-menu-grid">
      {items.filter(item=>showTimeline||item.title!=='timeline.title').map((item) => <MenuCard key={item.path} to={item.path} className="location-mode-card" icon={<item.icon size={22} />}
        label={t(item.title)} description={t(item.description)} color={item.accent} />)}
    </div>
  </Page>;
}
