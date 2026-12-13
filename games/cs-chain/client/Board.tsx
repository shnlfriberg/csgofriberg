import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Clock3, CornerDownLeft, Flag, Heart } from 'lucide-react';
import PlayerCombobox from '../../../client/src/components/PlayerCombobox';
import { useGamePlayerList } from '../../../client/src/api/useGamePlayerList';
import { useCountdown } from '../../../client/src/hooks/useCountdown';
import { topicLabel, type Game } from './types';
import './style.css';

export function countdown(ms: number) {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
}

function ActiveClock({ deadline, offset }: { deadline: number; offset: number }) {
  const seconds = useCountdown(deadline, offset);
  return <>{countdown(seconds * 1000)}</>;
}
export default function Board({
  game: g,
  busy = false,
  feedback,
  onPick,
  onRefresh,
}: {
  game: Game;
  busy?: boolean;
  feedback?: string | null;
  onPick?: (id: number) => void;
  onRefresh?: () => void;
}) {
  const { t } = useTranslation(),
    [query, setQuery] = useState('');
  const baseline = useMemo(
    () => ({ local: performance.now(), wall: Date.now(), server: g.serverTime }),
    [g.serverTime, g.gameId],
  );
  const offset = baseline.server - baseline.wall;
  const mine = g.active === g.me,
    input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (g.finished || !onRefresh) return;
    const id = setTimeout(
      onRefresh,
      Math.max(50, g.deadline - baseline.server + baseline.local - performance.now() + 50),
    );
    return () => clearTimeout(id);
  }, [g.finished, g.deadline, baseline, onRefresh]);
  useEffect(() => {
    setQuery('');
    if (mine && !g.finished) input.current?.focus({ preventScroll: true });
  }, [g.gameId, g.turn, mine, g.finished]);
  const roster = useGamePlayerList('chainGame', g.finished ? undefined : g.gameId, g.eligibleCount);
  const submit = (id?: number) => {
    const serverNow = baseline.server + Math.max(0, performance.now() - baseline.local);
    if (id && mine && !busy && !g.finished && serverNow < g.deadline) onPick?.(id);
  };
  return (
    <div className="chain-board">
      <section className="card chain-prompt">
        <h2>{topicLabel(t, g.topic)}</h2>
        {g.topic.includes('team:') && <small>{t('chain.teamRule')}</small>}
        <div className="chain-clocks">
          {g.seats.map((s) => (
            <div key={s.side} className={'chain-clock ' + (!g.finished && s.side === g.active ? 'on' : '')}>
              <span>{g.scene === 'solo' ? t('chain.solo') : s.name}</span>
              <strong>
                <Clock3 size={17} />
                {!g.finished && s.side === g.active ? (
                  <ActiveClock deadline={g.deadline} offset={offset} />
                ) : (
                  countdown(s.remaining)
                )}
              </strong>
              <small>{t('chain.score', { n: s.score })}</small>
              {s.lives != null && g.maxLives != null && (
                <span className="chain-lives" role="img" aria-label={t('chain.lives', { n: s.lives, max: g.maxLives })}>
                  {Array.from({ length: g.maxLives }, (_, i) => (
                    <Heart key={i} size={14} aria-hidden="true" className={i < s.lives! ? 'filled' : undefined} />
                  ))}
                </span>
              )}
            </div>
          ))}
        </div>
      </section>
      {g.finished ? (
        <section className="card chain-result">
          <Flag size={22} />
          <h3>{t('chain.' + (g.seats[g.me]?.outcome ?? g.end))}</h3>
          {g.scene !== 'solo' && <small>{t('chain.' + g.end)}</small>}
          <span>{t('chain.score', { n: g.seats[g.me]?.score ?? 0 })}</span>
        </section>
      ) : (
        <section className="card chain-entry">
          {roster.loading && <p>{t('common.loading')}</p>}
          {roster.error && <p role="alert">{roster.error} <button className="btn btn-ghost btn-sm" onClick={roster.retry}>{t('common.retry')}</button></p>}
          <label htmlFor="chain-id">{t(mine ? 'chain.myTurn' : 'chain.theirTurn')}</label>
          <PlayerCombobox
            inputId="chain-id"
            inputRef={input}
            listId="chain-options"
            optionIdPrefix="chain-option-"
            inputWrapperClassName="chain-input"
            placeholder={t('chain.pick')}
            players={roster.players}
            maxResults={12}
            ignoreSeparators
            query={query}
            onQueryChange={setQuery}
            disabled={!mine}
            busy={busy}
            loop={false}
            onSelect={(player) => submit(player.id)}
            inputSuffix={({ activeOption, selectActive }) => (
              <button
                className="btn"
                disabled={!mine || busy || !activeOption}
                aria-label={t('common.pickPlayer')}
                onClick={selectActive}
              >
                <CornerDownLeft size={18} />
              </button>
            )}
            renderFooter={({ matches }) => (
              <small role="status">
                {feedback ? t('chain.' + feedback) : mine && query && !matches.length ? t('chain.noMatch') : ''}
              </small>
            )}
          />
        </section>
      )}
      <section className="card chain-history">
        <h3>{t('chain.log')}</h3>
        <ol reversed>
          {[...g.moves].reverse().map((m, i) => (
            <li key={g.moves.length - i}>
              <span>
                {m.verdict === 'correct' ? <Check size={15} /> : t('chain.' + m.verdict)} <b>{m.nickname}</b>
              </span>
              <small>
                {g.scene !== 'solo' && g.seats[m.side].name + ' · '}
                {countdown(m.remaining)}
              </small>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
