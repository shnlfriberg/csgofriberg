import { type Ref, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  SkipForward,
  Timer,
  WifiOff,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import GuessBoard from '../components/GuessBoard';
import { useCountdown } from '../hooks/useCountdown';
import type { MultiplayerGuessFeedback, RoomPlayer, RoomState } from '../types';
import type { AnnotatedGuess } from './types';

/** 使用浏览器单调时钟显示服务端校准后的截止时间。 */
export function Countdown({ deadline, onExpire }: { deadline: number | null; onExpire?: () => void }) {
  const wallDeadline = useMemo(
    () => (deadline ? Date.now() + (deadline - performance.now()) : null),
    [deadline],
  );
  const left = useCountdown(wallDeadline);
  const onExpireRef = useRef(onExpire);
  onExpireRef.current = onExpire;
  const expiredRef = useRef(false);

  useEffect(() => {
    expiredRef.current = false;
    if (!deadline) return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      expiredRef.current = true;
      onExpireRef.current?.();
      return;
    }
    const timer = window.setTimeout(() => {
      if (!expiredRef.current) {
        expiredRef.current = true;
        onExpireRef.current?.();
      }
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [deadline]);

  if (!deadline) return null;
  const m = Math.floor(left / 60);
  const s = left % 60;
  return (
    <span className={`countdown ${left <= 15 ? 'urgent' : ''}`}>
      <Timer size={15} />
      {m}:{String(s).padStart(2, '0')}
    </span>
  );
}

export function GuessCooldownStatus({ until }: { until: number }) {
  const { t } = useTranslation();
  const [remaining, setRemaining] = useState(() => Math.max(0, until - performance.now()));
  useEffect(() => {
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      const next = Math.max(0, until - performance.now());
      setRemaining(next);
      if (next <= 0) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      timer = window.setTimeout(schedule, Math.min(100, next));
    };
    const onVisibility = () => schedule();
    schedule();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [until]);
  if (remaining <= 0) return null;
  return <>{t('multi.cooldown', { seconds: (remaining / 1000).toFixed(1) })}</>;
}

export function PlayerBoard({
  player,
  room,
  title,
  isSelf = false,
  endRef,
}: {
  player: RoomPlayer;
  room: RoomState;
  title: string;
  isSelf?: boolean;
  endRef?: Ref<HTMLDivElement>;
}) {
  const { t } = useTranslation();
  return (
    <div className={`card player-board${isSelf ? ' player-board-self' : ' player-board-opponent'}`} style={{ margin: 0 }}>
      <h3>
        {title}
        <span className="muted" style={{ fontWeight: 400 }}>
          {player.guessCount}/{room.maxGuesses}
        </span>
        {!player.connected && (
          <span className="badge red">
            <WifiOff size={12} />
            {t('multi.offline')}
          </span>
        )}
        {player.skipped && <span className="badge"><SkipForward size={12} />{t('multi.roundSkipped')}</span>}
      </h3>
      {player.guesses.length ? (
        <GuessBoard guesses={player.guesses} />
      ) : (
        <p className="muted">{t('multi.noGuesses')}</p>
      )}
      {endRef && <div className="guess-list-end" ref={endRef} aria-hidden="true" />}
    </div>
  );
}

function CompactFeedback({ feedback }: { feedback: MultiplayerGuessFeedback | undefined }) {
  const attributes = feedback ? [
    { level: feedback.correct ? 'correct' : 'wrong' },
    feedback.attributes.team,
    feedback.attributes.nationality,
    feedback.attributes.age,
    feedback.attributes.role,
    feedback.attributes.majorChampionships,
    feedback.attributes.majorAppearances,
    feedback.attributes.isActive,
  ] : [];
  return (
    <span className="compact-feedback" aria-hidden="true">
      {attributes.length
        ? attributes.map((attribute, index) => (
            <i key={index} className={attribute.level}>
              {'hint' in attribute && attribute.hint === 'higher' && <ArrowUp />}
              {'hint' in attribute && attribute.hint === 'lower' && <ArrowDown />}
            </i>
          ))
        : Array.from({ length: 8 }, (_, index) => <i key={index} className="empty" />)}
    </span>
  );
}

export function CompactPlayers({
  players,
  room,
  expandedKeys,
  onToggle,
}: {
  players: RoomPlayer[];
  room: RoomState;
  expandedKeys: ReadonlySet<string>;
  onToggle: (key: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <section className="compact-players" aria-label={t('multi.otherPlayers')}>
      {players.map((player, index) => {
        const expanded = expandedKeys.has(player.key);
        const latest = player.guesses.at(-1);
        return (
          <div className={`compact-player${player.eliminated ? ' compact-player-eliminated' : ''}`} key={player.key}>
            <button
              type="button"
              className="compact-player-row"
              aria-expanded={expanded}
              onClick={() => onToggle(player.key)}
            >
              <span className="compact-player-rank">{index + 1}</span>
              <span className="compact-player-name" title={player.name}>{player.name}</span>
              <strong className="compact-player-score">{player.score}</strong>
              <span className="compact-player-count">{player.guessCount}/{room.maxGuesses}</span>
              <CompactFeedback feedback={latest} />
              <span className="compact-player-state">
                {player.eliminated
                  ? t('multi.eliminated')
                  : !player.connected
                    ? t('multi.offline')
                    : player.skipped
                      ? t('multi.roundSkipped')
                      : ''}
              </span>
              <ChevronRight className={expanded ? 'expanded' : ''} size={16} />
            </button>
            {expanded && (
              <div className="compact-player-detail">
                {player.guesses.length
                  ? <GuessBoard guesses={player.guesses} />
                  : <p className="muted">{t('multi.noGuesses')}</p>}
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}

export function Relay2v2Boards({
  room,
  myKey,
  isReplay,
  displayedTeamScores,
  displayedTeamGuesses,
}: {
  room: RoomState;
  myKey: string;
  isReplay: boolean;
  displayedTeamScores: { a: number; b: number } | undefined;
  displayedTeamGuesses: Record<'a' | 'b', AnnotatedGuess[]>;
}) {
  const { t } = useTranslation();
  return (
    <div className="boards relay2v2-boards">
      {(['a', 'b'] as const).map((team) => {
        const members = room.players.filter((player) => player.team === team);
        const activeKey = room.teamTurnKeys?.[team] ?? null;
        const activeIndex = activeKey ? members.findIndex((player) => player.key === activeKey) : -1;
        const nextPlayer = activeIndex >= 0 && members.length > 1
          ? members[(activeIndex + 1) % members.length]
          : null;
        const guesses = displayedTeamGuesses[team];
        return (
          <div className="card player-board" key={team} style={{ margin: 0 }}>
            <h3>
              {team === 'a' ? t('multi.blueTeam') : t('multi.redTeam')}
              <span className="muted">{displayedTeamScores?.[team] ?? 0} · {guesses.length}/{room.maxGuesses}</span>
              {!isReplay && activeKey ? (
                <>
                  <span className="badge amber">
                    {activeKey === myKey
                      ? t('multi.yourTurn')
                      : t('multi.currentTurn', { player: room.players.find((player) => player.key === activeKey)?.name ?? '-' })}
                  </span>
                  {nextPlayer && (
                    <span className="muted">
                      {nextPlayer.key === myKey
                        ? t('multi.nextTurnSelf')
                        : t('multi.nextTurn', { player: nextPlayer.name })}
                    </span>
                  )}
                </>
              ) : !isReplay ? (
                <span className="badge amber">
                  {room.teamExhausted?.[team]
                    ? t('multi.relay2v2TeamExhausted')
                    : t('multi.relay2v2RoundComplete')}
                </span>
              ) : null}
            </h3>
            <p className="muted">{members.map((player) => player.name).join(' / ')}</p>
            {guesses.length ? (
              <GuessBoard
                guesses={guesses.map((guess) => guess.feedback)}
                rowAnnotations={guesses.map((guess) => ({
                  content: guess.label,
                  title: guess.label,
                  tone: guess.tone,
                }))}
              />
            ) : (
              <p className="muted">{t('multi.noGuesses')}</p>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function RelayBoard({
  room,
  myKey,
  displayedRelayGuesses,
  nextRelayTurnKey,
  nextRelayTurnPlayer,
  endRef,
}: {
  room: RoomState;
  myKey: string;
  displayedRelayGuesses: AnnotatedGuess[];
  nextRelayTurnKey: string | null;
  nextRelayTurnPlayer: RoomPlayer | null | undefined;
  endRef: Ref<HTMLDivElement>;
}) {
  const { t } = useTranslation();
  return (
    <div className="card player-board relay-board" style={{ margin: 0 }}>
      <h3>
        {t('multi.sharedGuesses')}
        <span className="muted">{displayedRelayGuesses.length}/{room.maxGuesses}</span>
        {room.currentTurnKey && (
          <>
            <span className="badge amber">
              {room.currentTurnKey === myKey
                ? t('multi.yourTurn')
                : t('multi.currentTurn', {
                  player: room.players.find((player) => player.key === room.currentTurnKey)?.name ?? '-',
                })}
            </span>
            {nextRelayTurnPlayer && (
              <span className="muted">
                {nextRelayTurnKey === myKey
                  ? t('multi.nextTurnSelf')
                  : t('multi.nextTurn', { player: nextRelayTurnPlayer.name })}
              </span>
            )}
          </>
        )}
      </h3>
      {displayedRelayGuesses.length ? (
        <GuessBoard
          guesses={displayedRelayGuesses.map((guess) => guess.feedback)}
          rowAnnotations={displayedRelayGuesses.map((guess) => ({
            content: guess.label,
            title: guess.label,
            tone: guess.tone,
          }))}
        />
      ) : (
        <p className="muted">{t('multi.noGuesses')}</p>
      )}
      <div className="guess-list-end" ref={endRef} aria-hidden="true" />
    </div>
  );
}
