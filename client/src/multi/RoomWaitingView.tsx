import type { ReactNode } from 'react';
import { Check, CircleAlert, Crown, Hourglass, Play, WifiOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { PlayerStatsView } from '../components/PlayerStatsDialog';
import type { RoomPlayer, RoomState } from '../types';
import { difficultyLabel } from '../utils/difficulty';
import { DEFAULT_ROUND_DURATION_MS } from './types';

function matchmakingAverageClass(value: number | null | undefined): string {
  if (value == null) return '';
  if (value < 3.5) return ' matchmaking-average-low';
  if (value <= 4.5) return ' matchmaking-average-medium';
  return ' matchmaking-average-high';
}

export default function RoomWaitingView({
  room,
  me,
  opponent,
  isSpectator,
  isHost,
  isRelay2v2,
  opponentPreview,
  renderStatsButton,
  onOpenOpponentStats,
  onEmit,
}: {
  room: RoomState;
  me: RoomPlayer | undefined;
  opponent: RoomPlayer | undefined;
  isSpectator: boolean;
  isHost: boolean;
  isRelay2v2: boolean;
  opponentPreview: PlayerStatsView | null;
  renderStatsButton: (player: RoomPlayer | undefined) => ReactNode;
  onOpenOpponentStats: (stats: PlayerStatsView) => void;
  onEmit: (event: string, payload?: unknown) => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="card room-waiting-card">
      {!room.matchmaking && (
        <section className="room-attributes" aria-labelledby="room-attributes-title">
          <h3 id="room-attributes-title">{t('multi.roomAttributes')}</h3>
          <ul>
            <li>{t('multi.database', { type: difficultyLabel(t, room.dbType) })}</li>
            <li>{room.gameMode === 'relay'
              ? t('multi.relayRounds', { rounds: room.totalRounds })
              : t('multi.format', { bo: room.boType })}</li>
            <li>{t('multi.roomCapacity', {
              current: room.players.length,
              max: room.maxPlayers ?? 2,
            })}</li>
            <li>{t('multi.customRulesSummary', {
              guesses: room.maxGuesses,
              interval: room.guessIntervalMs / 1000,
              duration: (room.roundDurationMs ?? DEFAULT_ROUND_DURATION_MS) / 1000,
            })}</li>
            <li>{room.allowSpectators
              ? t('multi.allowSpectating')
              : t('multi.denySpectating')}</li>
            <li>{room.verifiedOnly
              ? t('multi.verifiedRoomOnly')
              : t('multi.anyoneCanJoin')}</li>
            <li>{room.anonymous ? t('multi.anonymousRoom') : t('multi.showNames')}</li>
          </ul>
        </section>
      )}
      {room.players.map((p) => (
        <div key={p.key} className="room-player-row">
          <b>{p.name}</b>
          {p.key === room.hostKey && <Crown size={15} color="var(--warning)" />}
          {renderStatsButton(p)}
          {!p.connected && (
            <span className="badge red">
              <WifiOff size={12} />
              {t('multi.disconnected')}
            </span>
          )}
          {p.ready ? (
            <span className="badge green">
              <Check size={12} />
              {t('multi.ready')}
            </span>
          ) : (
            <span className="badge amber">
              <Hourglass size={12} />
              {t('multi.notReady')}
            </span>
          )}
          {isRelay2v2 && p.team && <span className="badge">{p.team === 'a' ? t('multi.blueTeam') : t('multi.redTeam')}</span>}
        </div>
      ))}
      {isRelay2v2 && me && (
        <div className="room-ready-actions">
          <span className="muted">{t('multi.chooseTeam')}</span>
          {(['a', 'b'] as const).map((team) => (
            <button
              key={team}
              className={`btn btn-sm ${me.team === team ? 'btn-accent' : 'btn-ghost'}`}
              disabled={room.players.filter((player) => player.team === team).length >= 2 && me.team !== team}
              onClick={() => onEmit('room:team-select', { team })}
            >
              {team === 'a' ? t('multi.blueTeam') : t('multi.redTeam')}
            </button>
          ))}
        </div>
      )}
      {room.players.length < 2 && (
        <p className="muted">{t('multi.waitingOpponent')}</p>
      )}
      {room.matchmaking && opponent && (
        <div className="matchmaking-opponent-preview">
          <span>{t('multi.opponentRecentWinningGuessAverage')}</span>
          <strong className={matchmakingAverageClass(
            opponentPreview?.stats.multi.recentAverageWinningGuesses
          )}>
            {opponentPreview?.stats.multi.recentAverageWinningGuesses?.toFixed(1) ?? '-'}
          </strong>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={!opponentPreview}
            onClick={() => opponentPreview && onOpenOpponentStats(opponentPreview)}
          >
            <CircleAlert size={15} />
            {t('multi.viewRecentMatches')}
          </button>
        </div>
      )}
      {!isSpectator && (
        <div className="room-ready-actions">
          {room.matchmaking ? (
            <button
              className="btn btn-success"
              onClick={() => onEmit('room:ready', { ready: !me?.ready })}
            >
              <Check size={16} />
              {me?.ready ? t('multi.cancelReady') : t('multi.readyAction')}
            </button>
          ) : isHost ? (
            <button
              className="btn btn-success"
              onClick={() => onEmit('game:start')}
              disabled={isRelay2v2
                ? room.players.length !== 4 || room.players.filter((p) => p.team === 'a').length !== 2 || room.players.filter((p) => p.team === 'b').length !== 2 || !room.players.every((p) => p.connected) || !room.players.filter((p) => p.key !== room.hostKey).every((p) => p.ready)
                : room.players.length < 2 || !room.players.every((p) => p.connected) || !room.players.filter((p) => p.key !== room.hostKey).every((p) => p.ready)}
            >
              <Play size={16} />
              {t('multi.startGame')}
            </button>
          ) : (
            <button
              className="btn btn-success"
              onClick={() => onEmit('room:ready', { ready: !me?.ready })}
            >
              <Check size={16} />
              {me?.ready ? t('multi.cancelReady') : t('multi.readyAction')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
