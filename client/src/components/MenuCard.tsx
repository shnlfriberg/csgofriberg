import { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight } from 'lucide-react';
import { preloadPath } from '../routePreload';

interface Props {
  to: string;
  icon: ReactNode;
  label: string;
  description: string;
  color: string;
  eventName?: string;
  className?: string;
}

/** 首页田字格入口卡片 */
export default function MenuCard({ to, icon, label, description, color, eventName, className }: Props) {
  const triggerPreload = () => {
    void preloadPath(to);
  };
  return (
    <Link
      to={to}
      className={`menu-card${className ? ` ${className}` : ''}`}
      style={{ ['--menu-color' as string]: color }}
      data-umami-event={eventName}
      onMouseEnter={triggerPreload}
      onFocus={triggerPreload}
      onTouchStart={triggerPreload}
    >
      <span className="menu-icon">{icon}</span>
      <span className="menu-copy">
        <span className="menu-label">{label}</span>
        <span className="menu-description">{description}</span>
      </span>
      <ArrowUpRight className="menu-arrow" size={18} aria-hidden="true" />
    </Link>
  );
}
