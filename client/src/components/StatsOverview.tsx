import { BarChart3, Users } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '../styles/location.css';
import '../card-link/style.css';

export type StatRows = [string, string | number][];

export default function StatsOverview({ personal, global, error, note }: {
  personal?: StatRows;
  global?: StatRows;
  error?: string;
  note: string;
}) {
  const { t } = useTranslation();
  return <>
    <div className="stats-overview-grid">
      {(['personal', 'global'] as const).map(scope => {
        const rows = scope === 'personal' ? personal : global;
        const title = t('stats.' + scope);
        return <section className="card" key={scope}>
          <h3>{scope === 'personal' ? <BarChart3 size={16} /> : <Users size={16} />}{title}</h3>
          {rows ? <table aria-label={title} className="table stats-summary-table"><tbody>
            {rows.map(([label, value]) => <tr key={label}><td>{label}</td><td className="stat-value">{value}</td></tr>)}
          </tbody></table> : <p role="status">{t(error ? 'stats.loadFailed' : 'common.loading')}</p>}
        </section>;
      })}
    </div>
    <p className="muted">{note}</p>
  </>;
}
