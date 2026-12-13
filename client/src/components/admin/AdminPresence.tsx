import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Users } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getSocket } from '../../api/socket';
import { getPresenceFamilies } from '../../modes/registry';
import type { PresenceStats } from '../../types';

const FAMILIES = getPresenceFamilies();

/** Subscribe to live presence for as long as the admin console is open and visible. */
export function usePresence(): PresenceStats | null {
  const [presence, setPresence] = useState<PresenceStats | null>(null);
  useEffect(() => {
    const socket = getSocket();
    const onStats = (stats: PresenceStats) => setPresence(stats);
    const subscribe = () => {
      if (document.visibilityState !== 'hidden') socket.emit('presence:subscribe');
    };
    const onVisibilityChange = () => {
      if (!socket.connected) return;
      if (document.visibilityState === 'hidden') socket.emit('presence:unsubscribe');
      else socket.emit('presence:subscribe');
    };
    socket.on('presence:stats', onStats);
    socket.on('connect', subscribe);
    document.addEventListener('visibilitychange', onVisibilityChange);
    if (socket.connected) subscribe();
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      socket.emit('presence:unsubscribe');
      socket.off('presence:stats', onStats);
      socket.off('connect', subscribe);
    };
  }, []);
  return presence;
}

export function OnlinePill({ presence }: { presence: PresenceStats | null }) {
  const { t } = useTranslation();
  const count = presence?.onlineUsers;
  return (
    <Link className="admin-online-pill" to="/admin" title={t('adminUi.onlinePillTitle')} data-live={presence ? 'true' : 'false'}>
      <span className="admin-live-dot" aria-hidden="true" />
      {t('adminUi.onlinePill', { count: count ?? '—' })}
    </Link>
  );
}

/** Live online count and unfinished games per mode, grouped by game family. */
export default function AdminPresence({ presence }: { presence: PresenceStats | null }) {
  const { t } = useTranslation();
  const values = presence?.modes;
  const max = values ? Math.max(1, ...Object.values(values)) : 1;
  return (
    <section className="admin-presence" aria-label={t('presence.label')}>
      <dl className="admin-presence-total">
        <div className="admin-presence-online">
          <dt><Users size={16} aria-hidden="true" />{t('presence.online')}</dt>
          <dd>{presence?.onlineUsers ?? '—'}</dd>
        </div>
      </dl>
      <div className="admin-presence-families">
        {FAMILIES.map((family) => (
          <article className={`admin-presence-family is-${family.familyId}`} key={family.familyId}>
            <h3>{t(family.familyLabelKey)}</h3>
            <dl>
              {family.items.map(({ key, labelKey }) => {
                const value = values?.[key];
                return (
                  <div key={key}>
                    <dt>{t(labelKey)}</dt>
                    <dd>{value ?? '—'}</dd>
                    <span className="admin-presence-bar" aria-hidden="true">
                      <i style={{ width: value ? `${Math.max(4, (value / max) * 100)}%` : 0 }} />
                    </span>
                  </div>
                );
              })}
            </dl>
          </article>
        ))}
      </div>
      <p className="admin-presence-hint">{t('presence.hint')}</p>
    </section>
  );
}
