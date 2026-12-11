import { useTranslation } from 'react-i18next';
import type { Career, Scene } from './types';
export function CareerSummary({ value, filter }: { value: Career; filter?: Scene }) {
  const { t } = useTranslation();
  return (
    <div className="chain-stats">
      {(['solo', 'match', 'friend'] as const)
        .filter((s) => !filter || filter === s)
        .map((scene) => (
          <section key={scene}>
            <h4>{t('chain.' + scene)}</h4>
            <dl className="player-stats-list">
              {(scene === 'solo'
                ? (['played', 'best', 'average', 'full'] as const)
                : (['played', 'win', 'loss', 'draw', 'winRate', 'average'] as const)
              ).map((k) => (
                <div key={k}>
                  <dt>{t('chain.' + k)}</dt>
                  <dd>
                    {k === 'winRate'
                      ? (value[scene][k] * 100).toFixed(1) + '%'
                      : k === 'average'
                        ? value[scene][k].toFixed(1)
                        : value[scene][k]}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
    </div>
  );
}
