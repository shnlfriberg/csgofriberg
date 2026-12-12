import RoomCodeShare from '../components/RoomCodeShare';
import OptionGroup from '../components/OptionGroup';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, DoorOpen, House, LogOut, RotateCcw } from 'lucide-react';
import { useConfirm } from '../components/ConfirmDialog';
import { roomAction, occupiedOf, occupiedPath } from '../api/roomKernel';
import { getSocket } from '../api/socket';
import { errMsg } from '../api/client';
import { FriendBoard } from './FriendBoard';
import { DifficultySelect } from './DifficultySelect';
import { HandSelect } from './HandSelect';
import { BEST_OF, read, write, roomKey, modeLabel, modeRuleLabel, type BestOf, type Hand, type Mode, type Room } from './types';
import { requestId } from './requestId';
import { SeriesScore } from './SeriesScore';

const RESYNC_THROTTLE_MS = 1_500;
const FALLBACK_POLL_MS = 60_000;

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
    key = roomKey(userId);
  const confirm = useConfirm();
  const [id, setId] = useState(read(key)),
    [room, setRoom] = useState<(Room & { localDeadline: number }) | null>(null),
    [code, setCode] = useState('');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [occupied, setOccupied] = useState('');
  const [now, setNow] = useState(() => performance.now()),
    current = useRef(id),
    locked = useRef(false);
  const [bestOf, setBestOf] = useState<BestOf>(1);
  const createId = useRef<string | null>(null),
    mounted = useRef(true),
    lastSync = useRef(0);
  const remember = useCallback(
    (value: string | null) => {
      current.current = value;
      write(key, value);
      setId(value);
      if (!value) setRoom(null);
    },
    [key],
  );
  const accept = useCallback((v: Room) => {
    if (mounted.current && current.current === v.id) {
      lastSync.current = Date.now();
      const localDeadline = performance.now() + (v.deadline - (v.serverTime ?? Date.now()));
      setRoom((old) => old?.id === v.id && old.revision > v.revision ? old : {
        ...v,
        localDeadline: old && old.round === v.round && old.deadline === v.deadline ? Math.min(old.localDeadline, localDeadline) : localDeadline,
      });
    }
  }, []);
  const reading = useRef<{ id: string; again: boolean; done: Promise<void> } | null>(null);
  const recover = useCallback(async () => {
    const saved = current.current;
    if (!saved) return;
    if (reading.current?.id === saved) {
      reading.current.again = true;
      return reading.current.done;
    }
    const request = { id: saved, again: false, done: Promise.resolve() };
    reading.current = request;
    request.done = (async () => {
      do {
        request.again = false;
        try {
          lastSync.current = Date.now();
          const view = await roomAction<Room>('timeline:state', { id: saved });
          accept(view);
          if (mounted.current && current.current === saved) setError('');
        } catch (e) {
          if (!mounted.current || current.current !== saved) return;
          if ((e as { code?: string })?.code === 'GAME_NOT_FOUND') remember(null);
          setError(errMsg(e));
        }
      } while (request.again && mounted.current && current.current === saved);
    })().finally(() => { if (reading.current === request) reading.current = null; });
    return request.done;
  }, [accept, remember]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!id) return;
    const socket = getSocket();
    const changed = (p: { id: string }) => {
      if (p.id === id) void recover();
    };
    const onVisible = () => {
      if (document.hidden || !socket.connected) return;
      if (Date.now() - lastSync.current < RESYNC_THROTTLE_MS) return;
      void recover();
    };
    socket.on('timeline:changed', changed);
    socket.on('connect', recover);
    document.addEventListener('visibilitychange', onVisible);
    void recover();
    const poll = window.setInterval(() => {
      if (!document.hidden && socket.connected) void recover();
    }, FALLBACK_POLL_MS);
    return () => {
      window.clearInterval(poll);
      document.removeEventListener('visibilitychange', onVisible);
      socket.off('timeline:changed', changed);
      socket.off('connect', recover);
      if (socket.connected) void roomAction('timeline:unwatch', { id }).catch(() => {});
    };
  }, [id, recover]);
  useEffect(() => {
    if (room?.phase !== 'playing') return;
    setNow(performance.now());
    const timer = window.setInterval(() => setNow(performance.now()), 1000);
    const atDeadline = window.setTimeout(() => { setNow(performance.now()); void recover(); }, Math.max(0, room.localDeadline - performance.now()));
    return () => { window.clearInterval(timer); window.clearTimeout(atDeadline); };
  }, [room?.phase, room?.round, room?.localDeadline, recover]);
  async function run(action: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    setOccupied('');
    try {
      await action();
    } catch (e) {
      if (mounted.current) {
        setError(errMsg(e));
        const ref = occupiedOf(e);
        if (ref) setOccupied(occupiedPath(ref, userId));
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
    });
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
    {room.phase === 'playing' && t('timeline.remaining', { n: Math.max(0, Math.ceil((room.localDeadline - now) / 1000)) })}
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
      {error && (
        <p role="alert">
          {error} {occupied && <a href={occupied}>{t('timeline.start')}</a>}
        </p>
      )}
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
              busy={busy || (room.phase === 'playing' && now >= room.localDeadline)}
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
