import { AlertTriangle, Check, CheckCircle2, DoorOpen, Eye, X } from 'lucide-react';
import { Trans, useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import AnswerOverlay from '../components/AnswerOverlay';
import type { RoomPlayer, RoomState } from '../types';
import { Countdown } from './RoomBoards';
import type { MatchOver, RelayAbort, RoundOver } from './types';

const ROUND_OVER_REASON: Record<string, string> = {
  guessed: 'multi.roundReasons.guessed',
  exhausted: 'multi.roundReasons.exhausted',
  timeout: 'multi.roundReasons.timeout',
  skipped: 'multi.roundReasons.skipped',
  surrender: 'multi.roundReasons.surrender',
};

function matchOverReason(
  result: MatchOver,
  viewerKey: string,
  isSpectator: boolean,
  t: TFunction
): string {
  if (result.reason === 'score') return t('multi.matchReasons.score');
  if (result.reason === 'draw') return t('common.draw');
  if (result.reason === 'last_player_standing') return t('multi.matchReasons.lastPlayerStanding');
  if (result.reason === 'opponent_left') {
    if (isSpectator) return t('multi.matchReasons.sideLeft');
    return result.winnerKey === viewerKey ? t('multi.matchReasons.opponentLeft') : t('multi.matchReasons.selfLeft');
  }
  if (result.reason === 'disconnect_timeout') {
    if (result.winnerKey == null) return t('multi.matchReasons.bothDisconnected');
    if (isSpectator) return t('multi.matchReasons.sideTimeout');
    return result.winnerKey === viewerKey ? t('multi.matchReasons.opponentTimeout') : t('multi.matchReasons.selfTimeout');
  }
  return result.reason;
}

export default function RoomOverlays({
  room,
  myKey,
  leftPlayer,
  rightPlayer,
  opponent,
  isSpectator,
  isLargeClassicRoom,
  roundOver,
  nextRoundDeadline,
  matchOver,
  matchOverVisible,
  canRematch,
  rematchWantedByMe,
  rematchAcceptedCount,
  rematchRequiredCount,
  rematchBusy,
  leaving,
  reportBusy,
  relayAbort,
  onCloseRoundOver,
  onCloseMatchOver,
  onViewFinishedMatch,
  onToggleRematch,
  onLeaveRoom,
  onOpenReport,
  onReturnFromRelayAbort,
}: {
  room: RoomState;
  myKey: string;
  leftPlayer: RoomPlayer | undefined;
  rightPlayer: RoomPlayer | undefined;
  opponent: RoomPlayer | undefined;
  isSpectator: boolean;
  isLargeClassicRoom: boolean;
  roundOver: RoundOver | null;
  nextRoundDeadline: number | null;
  matchOver: MatchOver | null;
  matchOverVisible: boolean;
  canRematch: boolean;
  rematchWantedByMe: boolean;
  rematchAcceptedCount: number;
  rematchRequiredCount: number;
  rematchBusy: boolean;
  leaving: boolean;
  reportBusy: boolean;
  relayAbort: RelayAbort | null;
  onCloseRoundOver: () => void;
  onCloseMatchOver: () => void;
  onViewFinishedMatch: () => void;
  onToggleRematch: () => void;
  onLeaveRoom: () => void;
  onOpenReport: () => void;
  onReturnFromRelayAbort: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      {roundOver && !matchOver && (
        <AnswerOverlay
          title={
            room.gameMode === 'relay'
              ? t(roundOver.reason === 'guessed' ? 'multi.relayRoundSolved' : 'multi.relayRoundMissed')
              : room.gameMode === 'relay2v2'
                ? roundOver.winnerTeam
                  ? t('multi.teamWonRound', {
                    team: roundOver.winnerTeam === 'a' ? t('multi.blueTeam') : t('multi.redTeam'),
                  })
                  : t('multi.relay2v2Overtime')
                : roundOver.winnerKey == null
                  ? t('multi.roundDraw')
                  : roundOver.winnerKey === myKey
                    ? t('multi.roundWon')
                    : isSpectator
                      ? t('multi.playerWonRound', { player: room.players.find((p) => p.key === roundOver.winnerKey)?.name ?? '' })
                      : t('multi.roundLost')
          }
          answer={roundOver.answer}
          onClose={onCloseRoundOver}
          extra={
            <p className="muted">
              <Trans
                i18nKey={nextRoundDeadline ? 'multi.nextRoundCountdown' : 'multi.nextRoundSoon'}
                values={{ reason: ROUND_OVER_REASON[roundOver.reason] ? t(ROUND_OVER_REASON[roundOver.reason]) : '' }}
                components={{ countdown: <Countdown deadline={nextRoundDeadline} /> }}
              />
            </p>
          }
          actions={
            <button className="btn btn-ghost" onClick={onCloseRoundOver}>
              {t('multi.viewGame')}
            </button>
          }
        />
      )}

      {matchOver && matchOverVisible && (
        <AnswerOverlay
          title={
            room.gameMode === 'relay'
              ? t('multi.relayMatchComplete')
              : room.gameMode === 'relay2v2'
                ? matchOver.winnerTeam
                  ? t('multi.teamWonMatch', {
                    team: matchOver.winnerTeam === 'a' ? t('multi.blueTeam') : t('multi.redTeam'),
                  })
                  : t('multi.matchEnded')
                : matchOver.winnerKey == null
                  ? t('multi.matchEnded')
                  : isLargeClassicRoom || isSpectator
                    ? t('multi.playerWonMatch', { player: room.players.find((p) => p.key === matchOver.winnerKey)?.name ?? '' })
                    : matchOver.winnerKey === myKey
                      ? t('multi.matchWon')
                      : t('multi.matchLost')
          }
          answer={matchOver.answer}
          onClose={onCloseMatchOver}
          extra={
            <div className="match-over-extra">
              <p className="muted">
                {room.gameMode === 'relay' ? t('multi.relayFinalScore', {
                  solved: room.relaySolvedRounds ?? 0,
                  total: room.totalRounds ?? room.boType,
                }) : room.gameMode === 'relay2v2'
                  ? t('multi.finalScore', {
                    reason: matchOverReason(matchOver, myKey, isSpectator, t),
                    score: `${room.teamScores?.a ?? 0} : ${room.teamScores?.b ?? 0}`,
                  })
                  : isLargeClassicRoom
                    ? matchOverReason(matchOver, myKey, isSpectator, t)
                    : t('multi.finalScore', {
                      reason: matchOverReason(matchOver, myKey, isSpectator, t),
                      score: `${leftPlayer?.score ?? 0} : ${rightPlayer?.score ?? 0}`,
                    })}
              </p>
              {canRematch && (
                <p className="rematch-want-progress">
                  <CheckCircle2 size={17} aria-hidden="true" />
                  <span>{t('multi.rematchWantedProgress', {
                    accepted: rematchAcceptedCount,
                    required: rematchRequiredCount,
                  })}</span>
                </p>
              )}
            </div>
          }
          actions={
            <>
              <button className="btn btn-ghost" onClick={onViewFinishedMatch}>
                <Eye size={16} />
                {t('multi.viewGame')}
              </button>
              {canRematch && (
                <button
                  className={rematchWantedByMe ? 'btn btn-ghost' : 'btn btn-success'}
                  disabled={rematchBusy}
                  onClick={onToggleRematch}
                >
                  {rematchWantedByMe ? <X size={16} /> : <Check size={16} />}
                  {t(rematchWantedByMe ? 'multi.cancelRematchWant' : 'multi.wantRematch')}
                </button>
              )}
              <button className="btn btn-ghost" disabled={leaving} onClick={onLeaveRoom}>
                <DoorOpen size={16} />
                {leaving ? t('multi.leaving') : t('multi.returnLobby')}
              </button>
              {room.matchmaking && !isSpectator && opponent && !room.reportSubmitted && (
                <button className="match-report-link" type="button" disabled={reportBusy} onClick={onOpenReport}>
                  <AlertTriangle size={13} aria-hidden="true" />
                  {t('multi.reportOpponent')}
                </button>
              )}
              {room.matchmaking && room.reportSubmitted && <span className="badge amber">{t('multi.reportSubmitted')}</span>}
            </>
          }
        />
      )}

      {relayAbort && (
        <AnswerOverlay
          title={t('multi.relayAbortedTitle')}
          answer={null}
          extra={
            <p className="muted">
              {t(relayAbort.reason === 'player_left'
                ? 'multi.relayAbortedPlayerLeft'
                : 'multi.relayAbortedDisconnect')}
            </p>
          }
          actions={
            <button className="btn btn-ghost" onClick={onReturnFromRelayAbort}>
              <DoorOpen size={16} />
              {t('multi.returnLobby')}
            </button>
          }
        />
      )}
    </>
  );
}
