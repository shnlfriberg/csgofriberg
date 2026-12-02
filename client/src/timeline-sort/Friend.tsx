import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { roomAction, occupiedOf, occupiedPath } from '../api/roomKernel';
import { getSocket } from '../api/socket';
import { errMsg } from '../api/client';
import { FriendBoard } from './FriendBoard';
import { DifficultySelect } from './DifficultySelect';
import { HandSelect } from './HandSelect';
import { BEST_OF, read, write, roomKey, modeLabel, modeRuleLabel, type BestOf, type Hand, type Mode, type Room } from './types';
import { SeriesScore } from './SeriesScore';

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
  const createId = useRef(crypto.randomUUID()),
    mounted = useRef(true);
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
      const localDeadline = performance.now() + (v.deadline - (v.serverTime ?? Date.now()));
      setRoom((old) => old?.id === v.id && old.revision > v.revision ? old : {
        ...v,
        localDeadline: old && old.round === v.round && old.deadline === v.deadline ? Math.min(old.localDeadline, localDeadline) : localDeadline,
      });
    }
  }, []);
  const recover = useCallback(async () => {
    const saved = current.current;
    if (!saved) return;
    try {
      const v = await roomAction<Room>('timeline:state', { id: saved });
      accept(v);
      if (mounted.current && current.current === saved) setError('');
    } catch (e) {
      if (!mounted.current || current.current !== saved) return;
      if ((e as { code?: string })?.code === 'GAME_NOT_FOUND') remember(null);
      setError(errMsg(e));
    }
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
    socket.on('timeline:changed', changed);
    socket.on('connect', recover);
    void recover();
    const poll = window.setInterval(() => void recover(), 15000);
    return () => {
      window.clearInterval(poll);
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
        event === 'create' ? { id: createId.current, mode, hand, bestOf } : { code: code.trim() },
      );
      if (mounted.current) {
        remember(v.id);
        accept(v);
        createId.current = crypto.randomUUID();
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
  const me = room?.players.find((s) => s.me);
  const roomHand = room?.hand ?? (room?.game ? (room.game.cards.length === 7 ? 7 : 5) : hand);
  return (
    <section className="ts-panel">
      <p>{t('timeline.friendHint')}</p>
      <div className="ts-controls">
        <label>{t('timeline.seriesFormat')}{' '}
          <select value={room?.series?.bestOf ?? bestOf} onChange={(e) => setBestOf(Number(e.target.value) as BestOf)} disabled={busy || Boolean(id)}>
            {BEST_OF.map((bo) => <option key={bo} value={bo}>{t('timeline.seriesChoice', { bo, wins: (bo + 1) / 2 })}</option>)}
          </select>
        </label>
        <HandSelect hand={roomHand} onChange={onHandChange} disabled={busy || Boolean(id)} />
        <DifficultySelect mode={room?.mode ?? mode} onChange={onModeChange} disabled={busy || Boolean(id)} />
      </div>
      {error && (
        <p role="alert">
          {error} {occupied && <a href={occupied}>{t('timeline.start')}</a>}
        </p>
      )}
      {!id ? (
        <>
          <p className="muted">{t(modeRuleLabel(mode, hand))}</p>
          <div className="ts-actions">
            <button className="btn" disabled={busy} onClick={() => void enter('create')}>
              {t('timeline.create')}
            </button>
            <label>
              {t('timeline.code')}{' '}
              <input maxLength={10} value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} />
            </label>
            <button
              className="btn"
              disabled={busy || code.trim().length !== 10}
              onClick={() => void enter('join')}
            >
              {t('timeline.join')}
            </button>
          </div>
        </>
      ) : !room ? (
        <button className="btn" onClick={() => void recover()}>
          {t('timeline.retry')}
        </button>
      ) : (
        <>
          <h3>
            {t('timeline.code')} <code>{room.code}</code>
          </h3>
          <p>
            {t(modeLabel(room.mode, room.game?.rule))} · {t('timeline.' + room.phase)}{' '}
            {room.phase === 'playing' &&
              t('timeline.remaining', { n: Math.max(0, Math.ceil((room.localDeadline - now) / 1000)) })}
          </p>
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
          {room.game && (
            <FriendBoard
              key={room.game.gameId}
              game={room.game}
              identity={String(userId ?? 'guest')}
              busy={busy || (room.phase === 'playing' && now >= room.localDeadline)}
              roomId={room.id} round={room.round} deadline={room.localDeadline} recover={recover}
              onSubmit={(order, requestId) =>
                act('submit', { gameId: room.game!.gameId, order, requestId })
              }
            />
          )}
          <div className="ts-actions">
            {room.phase === 'waiting' &&
              (room.host ? (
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
              ))}
            {room.phase === 'finished' && room.series?.status !== 'forfeit' && room.players.filter((p) => !p.left).length >= 2 && (
              <button
                className="btn"
                disabled={busy}
                onClick={() => void act('vote', { wanted: !me?.vote })}
              >
                {t(me?.vote ? 'timeline.cancel' : room.series?.status === 'active' ? 'timeline.seriesNext'
                  : room.series?.status === 'won' ? 'timeline.seriesAgain' : 'timeline.vote')}
              </button>
            )}
            <button className="btn" disabled={busy} onClick={() => void act('leave')}>
              {t('timeline.leave')}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
