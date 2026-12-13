import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errMsg } from '../../../../client/src/api/client';
import { Panel } from '../../../../client/src/components/admin/ui';
import { Board } from '../Board';
import { HANDS, MODES, modeLabel, type Game, type Mode, type Hand } from '../types';

const path = '/admin/timeline-news/facts/playtest';
type Sample = { game: Game; picks: { key: string; sourceId: string }[] };

export default function FactPlaytest() {
  const { t } = useTranslation();
  const [mode, setMode] = useState<Mode>('normal');
  const [hand, setHand] = useState<Hand>(5);
  const [sample, setSample] = useState<Sample | null>(null);
  const [order, setOrder] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function start() {
    setBusy(true);
    setError('');
    try {
      const { data } = await api.post<Sample>(path, { mode, hand });
      setOrder(data.game.cards.map(card => card.key));
      setSample(data);
    } catch (e) { setError(errMsg(e)); }
    finally { setBusy(false); }
  }
  async function submit(answer: string[]) {
    if (!sample) return;
    setBusy(true);
    setError('');
    try {
      const { game, picks } = sample;
      const { data } = await api.post<Game>(path + '/grade', {
        mode: game.mode, hand: game.hand, gameId: game.gameId, release: game.release, picks, order: answer,
      });
      setSample({ game: data, picks });
    } catch (e) { setError(errMsg(e)); }
    finally { setBusy(false); }
  }
  return <Panel title={t('adminUi.navTimelineTest')} description={t('adminUi.descTimelineTest')}>
    <div className="timeline-search-fields">
      <label className="admin-field">{t('timeline.mode')}
        <select className="input" value={mode} onChange={e => setMode(e.target.value as Mode)} disabled={busy}>
          {MODES.map(value => <option value={value} key={value}>{t(modeLabel(value))}</option>)}
        </select>
      </label>
      <label className="admin-field">{t('timeline.hand')}
        <select className="input" value={hand} onChange={e => setHand(Number(e.target.value) as Hand)} disabled={busy}>
          {HANDS.map(value => <option value={value} key={value}>{t('timeline.handSize',{ size: value })}</option>)}
        </select>
      </label>
      <button className="btn primary" disabled={busy} onClick={() => void start()}>{t('adminUi.drawTestHand')}</button>
    </div>
    {error && <p className="admin-callout is-danger" role="alert">{error}</p>}
    {sample && <div className="ts-page timeline-test-board"><Board key={sample.game.gameId} game={sample.game}
      identity="admin-fact-preview" busy={busy} onSubmit={submit} draft={{ order, change: setOrder }} /></div>}
  </Panel>;
}
