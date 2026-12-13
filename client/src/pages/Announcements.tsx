import { useEffect, useState } from 'react';
import { Megaphone } from 'lucide-react';
import Page from '../components/Page';
import { fetchAnnouncements, type Announcement } from '../api/announcements';
import { errMsg } from '../api/client';
import { toast } from '../components/Toast';
import { useTranslation } from 'react-i18next';
import { currentLocale } from '../i18n';

export default function Announcements() {
  const { t } = useTranslation();
  const [items, setItems] = useState<Announcement[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    void fetchAnnouncements()
      .then((announcements) => {
        if (alive) setItems(announcements);
      })
      .catch((err) => {
        if (alive) toast.error(errMsg(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  return (
    <Page title={t('announcements.title')} icon={<Megaphone size={17} />}>
      {loading && (
        <div className="card" role="status" aria-label={t('common.loading')}>
          <div className="table-skeleton"><i /><i /><i /></div>
        </div>
      )}
      {!loading && !items.length && <p className="muted">{t('announcements.empty')}</p>}
      {items.map((a) => (
        <div key={a.id} className="card">
          <h3 style={{ marginTop: 0 }}>{a.title}</h3>
          <p style={{ whiteSpace: 'pre-wrap' }}>{a.content}</p>
          <p className="muted">{new Date(a.created_at).toLocaleString(currentLocale())}</p>
        </div>
      ))}
    </Page>
  );
}
