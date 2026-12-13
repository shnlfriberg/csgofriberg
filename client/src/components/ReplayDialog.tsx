import '../styles/data-admin.css';
import SoupLog from '../../../games/turtle-soup/client/components/SoupLog';
import type { SoupEvent } from '../../../games/turtle-soup/client/turtleSoup';
import { useEffect, useId, useRef, useState } from 'react';
import { BarChart3, ChevronLeft, ChevronRight, Clock3, Swords, User, X } from 'lucide-react';
import Badge from './Badge';
import GuessBoard from './GuessBoard';
import { PlayerInfoTable } from './AnswerOverlay';
import ModalPortal from './ModalPortal';
import { useModalA11y } from '../hooks/useModalA11y';
import type { GuessFeedback, MatchReplay, MatchReplayRound, PlayerInfo, PlayerPerformanceStats } from '../types';
import { useTranslation } from 'react-i18next';
import { difficultyLabel } from '../utils/difficulty';
import PlayerStatsDialog from './PlayerStatsDialog';

export interface SingleReplay {
  type: 'single';
  variant?: 'classic' | 'turtle-soup';
  questionCount?: number;
  events?: SoupEvent[];
  id: number;
  mode: string;
  status: string;
  guessCount: number;
  createdAt: string;
  finishedAt: string;
  answer: PlayerInfo;
  guesses: GuessFeedback[];
}

export interface MultiReplay extends MatchReplay {
  type: 'multi';
}

export type Replay = SingleReplay | MultiReplay;

function AnswerSection({ answer }: { answer: PlayerInfo }) {
  const { t } = useTranslation();
  return (
    <section className="replay-answer" aria-label={t('replay.answerLabel')}>
      <h3>{t('replay.correctAnswer', { name: answer.nickname })}</h3>
      <PlayerInfoTable
        answer={{
          nickname: answer.nickname,
          team: answer.team,
          nationality: answer.nationality,
          region: answer.region,
          role: answer.role,
          majorChampionships: answer.majorChampionships,
          majorAppearances: answer.majorAppearances,
        }}
      />
    </section>
  );
}

function formatDecisionTime(value: number | null): string {
  if (value === null) return '-';
  if (value < 1_000) return `${value}ms`;
  return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}s`;
}

function DecisionTimes({ values }: { values: Array<number | null> | undefined }) {
  const { t } = useTranslation();
  if (!values?.length) return null;
  return (
    <div className="replay-decision-times" aria-label={t('replay.decisionTimes')}>
      <span className="replay-decision-times-label"><Clock3 size={13} />{t('replay.decisionTimes')}</span>
      <ol>
        {values.map((value, index) => (
          <li key={index} title={t('replay.decisionStep', { step: index + 1, time: formatDecisionTime(value) })}>
            <span>{index + 1}</span>{formatDecisionTime(value)}
          </li>
        ))}
      </ol>
    </div>
  );
}

interface ReplayDialogProps {
  replay: Replay;
  onClose: () => void;
  opponentStats?: PlayerPerformanceStats | null;
  opponentStatsLoading?: boolean;
  onViewOpponentStats?: () => void;
  showDecisionTimes?: boolean;
}

export default function ReplayDialog({
  replay,
  onClose,
  opponentStats = null,
  opponentStatsLoading = false,
  onViewOpponentStats,
  showDecisionTimes = false,
}: ReplayDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [roundIndex, setRoundIndex] = useState(0);
  const [showOpponentStats, setShowOpponentStats] = useState(false);
  const [selectedParticipantId, setSelectedParticipantId] = useState<string | null>(null);
  const roundCount = replay.type === 'multi' ? replay.rounds.length : 0;
  const activeRound = replay.type === 'multi' ? replay.rounds[roundIndex] : null;
  const multiParticipants = replay.type === 'multi' ? replay.participants ?? [] : [];
  const multiPlayerRounds = replay.type === 'multi' && activeRound?.players
    ? activeRound.players.map((roundPlayer) => ({
        ...roundPlayer,
        participant: multiParticipants.find((participant) => participant.id === roundPlayer.participantId),
      }))
    : [];
  const selectedRoundPlayer = multiPlayerRounds.find(
    (roundPlayer) => roundPlayer.participantId === selectedParticipantId
  ) ?? multiPlayerRounds.find((roundPlayer) => roundPlayer.participant?.isMe) ?? multiPlayerRounds[0];
  const opponentStatsOpen = Boolean(showOpponentStats && opponentStats && replay.type === 'multi');
  const opponentStatsOpenRef = useRef(opponentStatsOpen);
  opponentStatsOpenRef.current = opponentStatsOpen;

  useEffect(() => {
    setRoundIndex(0);
    setShowOpponentStats(false);
    setSelectedParticipantId(null);
  }, [replay.id, replay.type]);

  useEffect(() => {
    if (!multiPlayerRounds.length) return;
    if (multiPlayerRounds.some((roundPlayer) => roundPlayer.participantId === selectedParticipantId)) return;
    setSelectedParticipantId(
      multiPlayerRounds.find((roundPlayer) => roundPlayer.participant?.isMe)?.participantId
        ?? multiPlayerRounds[0].participantId
    );
  }, [multiPlayerRounds, selectedParticipantId]);

  useModalA11y({
    open: true,
    containerRef: dialogRef,
    onClose,
    suspended: opponentStatsOpen,
  });

  useEffect(() => {
    if (replay.type !== 'multi' || replay.rounds.length === 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (opponentStatsOpenRef.current || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'ArrowLeft') {
        setRoundIndex((current) => Math.max(0, current - 1));
      } else if (event.key === 'ArrowRight') {
        setRoundIndex((current) => Math.min(replay.rounds.length - 1, current + 1));
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [replay]);

  return (
    <>
      <ModalPortal>
        <div className="replay-backdrop" onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}>
          <div
            ref={dialogRef}
            className="replay-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-hidden={opponentStatsOpen || undefined}
            tabIndex={-1}
          >
          <div className="replay-heading">
            <div>
              <h2 id={titleId}>{replay.type === 'single' ? t(replay.variant === 'turtle-soup' ? 'soup.replayTitle' : 'replay.singleTitle') : t('replay.multiTitle')}</h2>
              <p>
                {replay.type === 'single'
                  ? t(replay.variant === 'turtle-soup' ? 'soup.replaySummary' : 'replay.singleSummary', {
                    questions: replay.questionCount, guesses: replay.guessCount,
                    mode: difficultyLabel(t, replay.mode),
                    result: replay.status === 'won' ? t('common.win') : t('common.loss'),
                    count: replay.guessCount,
                  })
                  : t('replay.multiSummary', {
                    mode: difficultyLabel(t, replay.mode),
                    bo: replay.gameMode === 'relay' ? replay.totalRounds : replay.boType,
                    opponent: replay.gameMode === 'relay2v2'
                      ? `${t('multi.blueTeam')} / ${t('multi.redTeam')}`
                      : replay.opponent?.displayId ?? t('stats.unknownOpponent'),
                    result: replay.result === 'cooperative'
                      ? t('multi.relayProgress', { solved: replay.relaySolvedRounds ?? 0, total: replay.totalRounds ?? 0 })
                      : replay.result === 'won' ? t('common.win') : replay.result === 'lost' ? t('common.loss') : t('common.draw'),
                    score: replay.gameMode === 'relay'
                      ? `${replay.relaySolvedRounds ?? 0}/${replay.totalRounds ?? 0}`
                      : replay.gameMode === 'relay2v2'
                        ? `${replay.teamScores?.a ?? 0}:${replay.teamScores?.b ?? 0}`
                      : replay.participants?.length
                        ? replay.participants.map((participant) => `${participant.isMe ? t('common.me') : participant.displayId} ${participant.score}`).join(' · ')
                        : `${replay.me.score}:${replay.opponent?.score ?? 0}`,
                  })}
              </p>
            </div>
            <button className="confirm-close" type="button" aria-label={t('replay.close')} onClick={onClose}>
              <X size={18} />
            </button>
          </div>
          <div className="replay-dialog-body">
            {replay.type === 'single' ? (
              <>
                <AnswerSection answer={replay.answer} />
                {replay.variant === 'turtle-soup' ? <>
                  <p>{t('soup.age')}: {replay.answer.age} · {t(replay.answer.isActive ? 'soup.active' : 'soup.retired')}</p>
                  <section className="replay-guesses"><h3>{t('soup.log')}</h3><SoupLog events={replay.events ?? []} /></section>
                </> : <section className="replay-guesses" aria-label={t('replay.guesses')}>
                  <h3>{t('replay.guesses')}</h3>
                  {replay.guesses.length
                    ? <GuessBoard guesses={replay.guesses} />
                    : <p className="muted">{t('replay.noGuesses')}</p>}
                </section>}
              </>
            ) : (
              <div className="replay-rounds">
                {activeRound ? (
                  <section className="replay-round" key={activeRound.round}>
                    <div className="replay-round-heading">
                      <h3>{t('replay.round', { round: activeRound.round })}</h3>
                      <Badge
                        text={replay.gameMode === 'relay'
                          ? activeRound.reason === 'guessed' ? t('multi.relayRoundSolved') : t('multi.relayRoundMissed')
                          : replay.gameMode === 'relay2v2'
                            ? activeRound.winnerTeam
                              ? t('multi.teamWonRound', { team: activeRound.winnerTeam === 'a' ? t('multi.blueTeam') : t('multi.redTeam') })
                              : t('multi.relay2v2RoundComplete')
                            : activeRound.winner === 'me' ? t('replay.meWon') : activeRound.winner === 'opponent' ? t('replay.opponentWon') : t('common.draw')}
                        color={activeRound.winner === 'me' || (replay.gameMode === 'relay' && activeRound.reason === 'guessed') || (replay.gameMode === 'relay2v2' && Boolean(activeRound.winnerTeam)) ? 'green' : 'gray'}
                      />
                    </div>
                    <AnswerSection answer={activeRound.answer} />
                    {replay.gameMode === 'relay2v2' ? (
                      <div className="replay-sides">
                        {(['a', 'b'] as const).map((team) => {
                          const teamGuesses = activeRound.teamGuesses?.[team] ?? [];
                          const teamName = team === 'a' ? t('multi.blueTeam') : t('multi.redTeam');
                          return (
                            <div className="replay-side" key={team}>
                              <h4><Swords size={15} />{teamName} <span>{activeRound.teamScores?.[team] ?? replay.teamScores?.[team] ?? 0}</span></h4>
                              {teamGuesses.length ? <>
                                <GuessBoard
                                  guesses={teamGuesses.map((guess) => guess.feedback)}
                                  rowAnnotations={teamGuesses.map((guess) => {
                                    const actorLabel = guess.actor === 'me' ? t('common.me') : guess.actorDisplayId ?? '-';
                                    return {
                                      content: actorLabel,
                                      title: actorLabel,
                                      tone: guess.actor === 'me' ? 'self' as const : 'other' as const,
                                    };
                                  })}
                                />
                                {showDecisionTimes && <DecisionTimes values={teamGuesses.map((guess) => guess.guessTime)} />}
                              </> : <p className="muted">{t('replay.noRoundGuesses')}</p>}
                            </div>
                          );
                        })}
                      </div>
                    ) : replay.gameMode === 'relay' ? (
                      <div className="replay-side">
                        <h4><Swords size={15} />{t('multi.sharedGuesses')}</h4>
                        {activeRound.sharedGuesses?.length ? <>
                          <GuessBoard
                            guesses={activeRound.sharedGuesses.map((guess) => guess.feedback)}
                            rowAnnotations={activeRound.sharedGuesses.map((guess) => {
                              const label = guess.actor === 'me'
                                ? t('replay.mySide')
                                : guess.actor === 'opponent'
                                  ? replay.opponent?.displayId ?? '-'
                                  : guess.actorDisplayId ?? '-';
                              return {
                                content: label,
                                title: label,
                                tone: guess.actor === 'me'
                                  ? 'self' as const
                                  : label !== '-' ? 'other' as const : undefined,
                              };
                            })}
                          />
                          {showDecisionTimes && (
                            <DecisionTimes values={activeRound.sharedGuesses.map((guess) => guess.guessTime)} />
                          )}
                        </> : <p className="muted">{t('replay.noRoundGuesses')}</p>}
                      </div>
                    ) : multiPlayerRounds.length > 2 && selectedRoundPlayer ? (
                      <div className="replay-multi-player-layout">
                        <div className="replay-participant-list" role="tablist" aria-label={t('multi.otherPlayers')}>
                          {multiPlayerRounds.map(({ participantId, participant }) => (
                            <button
                              type="button"
                              role="tab"
                              aria-selected={selectedRoundPlayer.participantId === participantId}
                              className={selectedRoundPlayer.participantId === participantId ? 'active' : ''}
                              key={participantId}
                              onClick={() => setSelectedParticipantId(participantId)}
                            >
                              <span>{participant?.isMe ? t('common.me') : participant?.displayId ?? '-'}</span>
                              <strong>{participant?.score ?? 0}</strong>
                            </button>
                          ))}
                        </div>
                        <div className="replay-side">
                          <h4><User size={15} />{selectedRoundPlayer.participant?.isMe
                            ? t('replay.mySide')
                            : selectedRoundPlayer.participant?.displayId ?? '-'}</h4>
                          {selectedRoundPlayer.guesses.length
                            ? <><GuessBoard guesses={selectedRoundPlayer.guesses} />{showDecisionTimes && <DecisionTimes values={selectedRoundPlayer.guessTimes} />}</>
                            : <p className="muted">{t('replay.noRoundGuesses')}</p>}
                        </div>
                      </div>
                    ) : <div className="replay-sides">
                      <div className="replay-side">
                        <h4><User size={15} />{t('replay.mySide')}</h4>
                        {activeRound.me.guesses.length
                          ? <><GuessBoard guesses={activeRound.me.guesses} />{showDecisionTimes && <DecisionTimes values={activeRound.me.guessTimes} />}</>
                          : <p className="muted">{t('replay.noRoundGuesses')}</p>}
                      </div>
                      <div className="replay-side">
                        <h4>
                          <Swords size={15} />
                          <span>{replay.opponent?.displayId ?? t('stats.unknownOpponent')}</span>
                          {onViewOpponentStats && (
                            <button
                              type="button"
                              className="player-stats-trigger"
                              aria-label={t('multi.viewPlayerStats', { player: replay.opponent?.displayId ?? '' })}
                              title={t('multi.viewStats')}
                              disabled={opponentStatsLoading}
                              onClick={() => {
                                setShowOpponentStats(true);
                                if (!opponentStats) onViewOpponentStats();
                              }}
                            >
                              {opponentStatsLoading ? <span className="player-stats-spinner" /> : <BarChart3 size={16} />}
                            </button>
                          )}
                        </h4>
                        {activeRound.opponent.guesses.length
                          ? <><GuessBoard guesses={activeRound.opponent.guesses} />{showDecisionTimes && <DecisionTimes values={activeRound.opponent.guessTimes} />}</>
                          : <p className="muted">{t('replay.noRoundGuesses')}</p>}
                      </div>
                    </div>}
                  </section>
                ) : <p className="muted">{t('replay.noRounds')}</p>}
                {roundCount > 0 && (
                  <div className="replay-round-pagination" aria-label={t('replay.pagination')}>
                    <button className="btn btn-ghost" type="button" aria-label={t('replay.previousRound')} title={t('replay.previousRound')} disabled={roundIndex === 0} onClick={() => setRoundIndex((current) => Math.max(0, current - 1))}>
                      <ChevronLeft size={17} />
                    </button>
                    <span>{t('replay.roundPage', { current: roundIndex + 1, total: roundCount })}</span>
                    <button className="btn btn-ghost" type="button" aria-label={t('replay.nextRound')} title={t('replay.nextRound')} disabled={roundIndex >= roundCount - 1} onClick={() => setRoundIndex((current) => Math.min(roundCount - 1, current + 1))}>
                      <ChevronRight size={17} />
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
          </div>
        </div>
      </ModalPortal>
      {opponentStatsOpen && opponentStats && replay.type === 'multi' && (
        <PlayerStatsDialog
          view={{ displayId: replay.opponent?.displayId ?? t('stats.unknownOpponent'), stats: opponentStats }}
          onClose={() => setShowOpponentStats(false)}
        />
      )}
    </>
  );
}
