import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Clock3, CornerDownLeft, Flag, Heart } from 'lucide-react';
import { searchPlayerList } from '../api/playerList';
import { useGamePlayerList } from '../api/useGamePlayerList';
import { useCountdown } from '../hooks/useCountdown';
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
    [query, setQuery] = useState(''),
    [index, setIndex] = useState(0);
  const baseline = useMemo(
    () => ({ local: performance.now(), wall: Date.now(), server: g.serverTime }),
    [g.serverTime, g.gameId],
  );
  const offset = baseline.server - baseline.wall;
  const mine = g.active === g.me,
    input = useRef<HTMLInputElement>(null),
    list = useRef<HTMLDivElement>(null);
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
    setIndex(0);
    if (mine && !g.finished) input.current?.focus({ preventScroll: true });
  }, [g.gameId, g.turn, mine, g.finished]);
  const roster = useGamePlayerList('chainGame', g.finished ? undefined : g.gameId, g.eligibleCount);
  const matches = useMemo(
    () => searchPlayerList(roster.players, query, { limit: 12, ignoreSeparators: true }),
    [roster.players, query],
  );
  useEffect(() => {
    list.current?.children[index]?.scrollIntoView?.({ block: 'nearest' });
  }, [index]);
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
          {roster.error && <p role="alert">{roster.error} <button className="btn btn-ghost btn-sm" onClick={roster.retry}>{t('grid.retry')}</button></p>}
          <label htmlFor="chain-id">{t(mine ? 'chain.myTurn' : 'chain.theirTurn')}</label>
          <div className="chain-input">
            <input
              id="chain-id"
              ref={input}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={!!matches.length && mine}
              aria-controls="chain-options"
              aria-activedescendant={matches[index] ? 'chain-option-' + matches[index].id : undefined}
              disabled={!mine}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="none"
              placeholder={t('chain.pick')}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault();
                  setIndex((n) =>
                    Math.max(0, Math.min(matches.length - 1, n + (e.key === 'ArrowDown' ? 1 : -1))),
                  );
                }
                if (e.key === 'Enter' && !e.repeat) {
                  e.preventDefault();
                  submit(matches[index]?.id);
                }
                if (e.key === 'Escape') setQuery('');
              }}
            />
            <button
              className="btn"
              disabled={!mine || busy || !matches[index]}
              aria-label={t('grid.pick')}
              onClick={() => submit(matches[index]?.id)}
            >
              <CornerDownLeft size={18} />
            </button>
          </div>
          <div ref={list} role="listbox" id="chain-options">
            {mine &&
              matches.map((p, i) => (
                <button
                  role="option"
                  aria-selected={index === i}
                  type="button"
                  key={p.id}
                  id={'chain-option-' + p.id}
                  disabled={busy}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => submit(p.id)}
                >
                  {p.nickname}
                </button>
              ))}
          </div>
          <small role="status">
            {feedback ? t('chain.' + feedback) : mine && query && !matches.length ? t('chain.noMatch') : ''}
          </small>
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
