import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DailyBoard } from './DailyBoard';
import { DifficultySelect } from './DifficultySelect';
import { HandSelect } from './HandSelect';
import type { Hand, Mode } from './types';
export default function TimelineLeaderboard() {
  const { t } = useTranslation(),
    [mode, setMode] = useState<Mode>('normal'),
    [hand, setHand] = useState<Hand>(5);
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const [day, setDay] = useState(today);
  return (
    <section className="card">
      <div className="ts-controls">
        <HandSelect hand={hand} onChange={setHand} />
        <DifficultySelect mode={mode} onChange={setMode} />
        <label>
          {t('timeline.daily')}{' '}
          <input
            className="input" type="date"
            value={day}
            max={today}
            onChange={(e) => {
              if (e.target.value) setDay(e.target.value);
            }}
          />
        </label>
      </div>
      <DailyBoard day={day} mode={mode} hand={hand} />
    </section>
  );
}
