import RoomCodeShare from '../../../client/src/components/RoomCodeShare';
import OptionGroup from '../../../client/src/components/OptionGroup';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, DoorOpen, House, LogOut, RotateCcw } from 'lucide-react';
import { useConfirm } from '../../../client/src/components/ConfirmDialog';
import { useOccupiedRoomPrompt } from '../../../client/src/components/OccupiedRoomDialog';
import { roomAction, occupiedOf } from '../../../client/src/api/roomKernel';
import { getSocket } from '../../../client/src/api/socket';
import { errMsg } from '../../../client/src/api/client';
import { useCountdown } from '../../../client/src/hooks/useCountdown';
import { useRoomSession } from '../../../client/src/hooks/useRoomSession';
import { FriendBoard } from './FriendBoard';
import { DifficultySelect } from './DifficultySelect';
import { HandSelect } from './HandSelect';
import { BEST_OF, modeLabel, modeRuleLabel, type BestOf, type Hand, type Mode, type Room } from './types';
import { roomSessionKeys } from '../../../client/src/utils/sessionStorage';
import { requestId } from '../../../client/src/utils/requestId';
import { SeriesScore } from './SeriesScore';

function RoomRemainingClock({ deadlineMs }: { deadlineMs: number }) {
  const { t } = useTranslation();
  const wallDeadline = useMemo(
    () => Date.now() + (deadlineMs - performance.now()),
    [deadlineMs],
  );
  const seconds = useCountdown(wallDeadline);
  return <>{t('timeline.remaining', { n: seconds })}</>;
}

export function Friend({
  mode,
  hand,
  onModeChange,
  onHandChange,
  userId,
}: {
  mode: Mode;
  hand: Hand;
  onModeChange: (mode: Mode) => void;
  onHandChange: (hand: Hand) => void;
  userId: number | null;
}) {
  const { t } = useTranslation(),
    key = roomSessionKeys.timeline(userId);
  const confirm = useConfirm();
  const [occupiedDialog, promptOccupied] = useOccupiedRoomPrompt();
  const [room, setRoom] = useState<(Room & { localDeadline: number }) | null>(null),
    [code, setCode] = useState('');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [expired, setExpired] = useState(false);
  const locked = useRef(false);
  const [bestOf, setBestOf] = useState<BestOf>(1);
  const createId = useRef<string | null>(null),
    mounted = useRef(true);
  const fetchRoomRef = useRef<(saved: string) => Promise<void>>(async () => {});

  const {
    roomId: id,
    roomIdRef: current,
    setRoomId,
    refresh: recover,
    markSynced,
  } = useRoomSession({
    storageKey: key,
    fetchOnMount: 'when-connected',
    changeEvents: 'timeline:changed',
    fetchState: (saved) => fetchRoomRef.current(saved),
    onUnwatch: (watchedId) => {
      if (getSocket().connected) void roomAction('timeline:unwatch', { id: watchedId }).catch(() => {});
    },
  });

  const remember = useCallback(
    (value: string | null) => {
      setRoomId(value);
      if (!value) setRoom(null);
    },
    [setRoomId],
  );
  const accept = useCallback((v: Room) => {
    if (mounted.current && current.current === v.id) {
      markSynced();
      const localDeadline = performance.now() + (v.deadline - (v.serverTime ?? Date.now()));
      setRoom((old) => old?.id === v.id && old.revision > v.revision ? old : {
        ...v,
        localDeadline: old && old.round === v.round && old.deadline === v.deadline ? Math.min(old.localDeadline, localDeadline) : localDeadline,
      });
    }
  }, [current, markSynced]);
  fetchRoomRef.current = async (saved: string) => {
    try {
      const view = await roomAction<Room>('timeline:state', { id: saved });
      accept(view);
      if (mounted.current && current.current === saved) setError('');
    } catch (e) {
      if (!mounted.current || current.current !== saved) return;
      if ((e as { code?: string })?.code === 'GAME_NOT_FOUND') remember(null);
      setError(errMsg(e));
    }
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (room?.phase !== 'playing') {
      setExpired(false);
      return;
    }
    const remaining = room.localDeadline - performance.now();
    if (remaining <= 0) {
      setExpired(true);
      void recover();
      return;
    }
    setExpired(false);
    const atDeadline = window.setTimeout(() => {
      setExpired(true);
      void recover();
    }, remaining);
    return () => window.clearTimeout(atDeadline);
  }, [room?.phase, room?.round, room?.localDeadline, recover]);
  async function run(action: () => Promise<void>, retryAfterLeaving = false) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      if (mounted.current) {
        const ref = occupiedOf(e);
        if (ref) {
          locked.current = false;
          setBusy(false);
          if ((await promptOccupied(ref)) === 'left' && retryAfterLeaving && mounted.current) {
            await run(action, false);
          }
          return;
        }
        setError(errMsg(e));
      }
    } finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  const enter = (event: 'create' | 'join') =>
    run(async () => {
      const v = await roomAction<Room>(
        'timeline:' + event,
        event === 'create' ? { id: createId.current ??= requestId(), mode, hand, bestOf } : { code: code.trim() },
      );
      if (mounted.current) {
        remember(v.id);
        accept(v);
        createId.current = null;
      }
    }, true);
  const act = (action: string, data: Record<string, unknown> = {}) =>
    run(async () => {
      if (!room) return;
      const v = await roomAction<Room | null>('timeline:action', {
        id: room.id,
        round: room.round,
        action,
        ...data,
      });
      if (!mounted.current) return;
      if (v) accept(v);
      else remember(null);
    });
  const validCode = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/.test(code);
  const me = room?.players.find((s) => s.me);
  const roomHand = room?.hand ?? (room?.game ? (room.game.cards.length === 7 ? 7 : 5) : hand);
  async function leave() {
    if (room?.series?.status === 'active' && room.series.number > 0 &&
      !await confirm({ title: t('timeline.exit'), message: t('timeline.exitSeries'), confirmLabel: t('timeline.exit') })) return;
    if (mounted.current) await act('leave');
  }
  const phase = room && <>
    {t('timeline.' + room.phase)}{' '}
    {room.phase === 'playing' && <RoomRemainingClock deadlineMs={room.localDeadline} />}
  </>;
  const roomPanel = room && (
    <div className="ts-room-info">
      <div className="ts-gamebar">
        {room.phase === 'waiting' ? <strong>{phase}</strong> : <strong>{t('timeline.code')} <code>{room.code}</code></strong>}
        {room.game && <span>{phase}</span>}
        <div className="ts-game-actions">
          {room.phase === 'finished' && room.series?.status !== 'forfeit' && room.players.filter(p => !p.left).length >= 2 && (
            <button className="btn btn-sm" disabled={busy} onClick={() => void act('vote', { wanted: !me?.vote })}>
              <RotateCcw size={15} />{t(me?.vote ? 'timeline.cancel' : room.series?.status === 'active' ? 'timeline.seriesNext' : 'timeline.restart')}
            </button>
          )}
          <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void leave()}>
            <LogOut size={15} />{t('timeline.exit')}
          </button>
        </div>
      </div>
      {!room.game && <p>
        {t(modeLabel(room.mode))} · {t('timeline.handSize', { size: roomHand })}
        {room.series && ' · BO' + room.series.bestOf}
      </p>}
      {room.phase === 'waiting' && (
        <p className="muted">{t(modeRuleLabel(room.mode, roomHand))}</p>
      )}
      {room.series && room.series.number > 0 &&
        <SeriesScore series={room.series} names={room.players.map((p) => p.name)} side={room.players.findIndex((p) => p.me)} />}
      <ul className="ts-members">
        {room.players.map((s, i) => (
          <li key={i}>
            <strong>{s.name}</strong> ·{' '}
            {t(
              'timeline.' +
                (s.left
                  ? 'abandoned'
                  : s.vote
                    ? 'voted'
                    : s.submitted
                      ? 'submitted'
                      : s.ready
                        ? 'ready'
                        : s.online
                          ? 'online'
                          : 'offline'),
            )}
            {s.score !== null && ' · ' + s.score + '/' + room.game?.cards.length}
          </li>
        ))}
      </ul>
    </div>
  );
  return (
    <section>
      {occupiedDialog}
      {error && <p role="alert">{error}</p>}
      {!id ? (
        <div className="ts-friend-lobby">
          <section className="card ts-setup">
            <h3><House size={17} />{t('timeline.create')}</h3>
            <div className="ts-controls">
              <OptionGroup label={t('timeline.seriesFormat')} options={BEST_OF} value={bestOf}
                onChange={setBestOf} disabled={busy} format={bo => 'BO' + bo} />
              <HandSelect hand={hand} onChange={onHandChange} disabled={busy} />
              <DifficultySelect mode={mode} onChange={onModeChange} disabled={busy} />
            </div>
            <p className="muted">{t('timeline.seriesChoice', { bo: bestOf, wins: (bestOf + 1) / 2 })} · {t(modeRuleLabel(mode, hand))}</p>
            <p className="muted">{t('timeline.friendHint')}</p>
            <button className="btn btn-green" disabled={busy} onClick={() => void enter('create')}>{t('timeline.create')}</button>
          </section>
          <section className="card ts-setup">
            <h3><DoorOpen size={17} />{t('timeline.joinRoom')}</h3>
            <form className="ts-join-form" onSubmit={event => { event.preventDefault(); if (validCode && !busy) void enter('join'); }}>
              <label>
                {t('timeline.code')}
                <input className="input" maxLength={5} placeholder={t('multi.roomCodePlaceholder')} autoCapitalize="characters" autoComplete="off"
                  onPaste={event => {
                    // Reject a long invitation as a whole instead of joining its five-character prefix.
                    event.preventDefault();
                    const pasted = event.clipboardData.getData('text').trim().toUpperCase();
                    setCode(pasted.length === 5 ? pasted : '');
                  }}
                  spellCheck={false} value={code} onChange={event => setCode(event.target.value.trim().toUpperCase())} />
              </label>
              <button className="btn" type="submit" disabled={busy || !validCode}>{t('timeline.join')}</button>
            </form>
          </section>
        </div>
      ) : !room ? (
        <button className="btn" onClick={() => void recover()}>
          {t('timeline.retry')}
        </button>
      ) : (
        <>
          {room.game ? (
            <FriendBoard
              key={room.game.gameId}
              game={room.game}
              identity={String(userId ?? 'guest')}
              busy={busy || (room.phase === 'playing' && expired)}
              roomId={room.id} round={room.round} deadline={room.localDeadline} recover={recover}
              onSubmit={(order, requestId) =>
                act('submit', { gameId: room.game!.gameId, order, requestId })
              }
            >
              {roomPanel}
            </FriendBoard>
          ) : <div className="card multi-lobby-created-card ts-waiting-room">
            <h3><Check size={16} />{t(room.host ? 'multi.roomCreated' : 'timeline.joinRoom')}</h3>
            <RoomCodeShare key={room.code} code={room.code} />
            {roomPanel}
            {room.phase === 'waiting' && (
              <div className="ts-actions ts-room-ready">
                {room.host ? (
                  <button
                    className="btn"
                    disabled={
                      busy ||
                      room.players.filter((s) => !s.left).length < 2 ||
                      room.players.some((s) => !s.left && !s.me && (!s.ready || !s.online))
                    }
                    onClick={() => void act('start')}
                  >
                    {t('timeline.begin')}
                  </button>
                ) : (
                  <button
                    className="btn"
                    disabled={busy}
                    onClick={() => void act('ready', { wanted: !me?.ready })}
                  >
                    {t(me?.ready ? 'timeline.cancel' : 'timeline.ready')}
                  </button>
                )}
              </div>
            )}
          </div>}
        </>
      )}
    </section>
  );
}
