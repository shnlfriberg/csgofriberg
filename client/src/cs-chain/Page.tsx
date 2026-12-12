import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Link2, Timer, Users } from 'lucide-react';
import Page from '../components/Page';
import MenuCard from '../components/MenuCard';
import RoomCodeShare from '../components/RoomCodeShare';
import { useOccupiedRoomPrompt } from '../components/OccupiedRoomDialog';
import { api, errMsg } from '../api/client';
import { getSocket } from '../api/socket';
import { occupiedOf, roomAction } from '../api/roomKernel';
import { ensureGuestSession, hasAuthHint } from '../api/session';
import { useAuth } from '../store/auth';
import { useCountdown } from '../hooks/useCountdown';
import { requestId } from '../timeline-sort/requestId';
import Board from './Board';
import type { Game, Room } from './types';

const home = '/entertainment/cs-chain';
const RESYNC_THROTTLE_MS = 1_500;
const SAFETY_FALLBACK_MS = 60_000;
const identity = () => (hasAuthHint() ? Promise.resolve() : ensureGuestSession());
function codeOf(e: unknown) {
  const error = e as { code?: string; response?: { data?: { code?: string } } };
  return error.response?.data?.code ?? error.code;
}
function ConfirmClock({ room }: { room: Room }) {
  const { t } = useTranslation();
  const offset = useMemo(() => room.serverTime - Date.now(), [room.serverTime]);
  const seconds = useCountdown(room.until, offset);
  return <span>{t('chain.timeLeft', { n: seconds })}</span>;
}
function Solo({ id, owner }: { id: string | null; owner: string | number }) {
  const { t } = useTranslation(),
    navigate = useNavigate();
  const [g, setGame] = useState<Game | null>(null),
    [msg, setMsg] = useState(''),
    [feedback, setFeedback] = useState<string | null>(null),
    [busy, setBusy] = useState(false);
  const pending = useRef<{ game: string; turn: number; player: number; requestId: string } | null>(null);
  const current = useRef(id),
    locked = useRef(false),
    live = useRef(true);
  current.current = id;
  const accept = useCallback((v: Game) => {
    if (live.current && current.current === v.gameId)
      setGame((old) => (old && old.gameId === v.gameId && old.serverTime > v.serverTime ? old : v));
  }, []);
  const refresh = useCallback(async () => {
    if (!id) return;
    try {
      await identity();
      const { data } = await api.get<Game>('/game/' + id + '/state');
      accept(data);
    } catch (e) {
      if (live.current && current.current === id) setMsg(errMsg(e));
    }
  }, [id, accept]);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    if (!id) return;
    const socket = getSocket(),
      sync = () => void refresh();
    sync();
    socket.on('chain:roster-changed', sync);
    socket.on('connect', sync);
    window.addEventListener('focus', sync);
    return () => {
      socket.off('chain:roster-changed', sync);
      socket.off('connect', sync);
      window.removeEventListener('focus', sync);
    };
  }, [id, refresh]);
  async function play(playerId?: number) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setMsg('');
    try {
      await identity();
      if (
        g &&
        id &&
        playerId !== undefined &&
        (!pending.current ||
          pending.current.game !== id ||
          pending.current.turn !== g.turn ||
          pending.current.player !== playerId)
      )
        pending.current = { game: id, turn: g.turn, player: playerId, requestId: requestId() };
      const state =
        playerId !== undefined && id && g
          ? await api.post<Game>('/game/' + id + '/guess', {
              variant: 'cs-chain',
              playerId,
              turn: g.turn,
              requestId: pending.current!.requestId,
            })
          : await api.post<Game>('/game/start', { mode: 'practice', variant: 'cs-chain' });
      if (!live.current || current.current !== id) return;
      pending.current = null;
      current.current = state.data.gameId;
      accept(state.data);
      setFeedback(state.data.feedback);
      if (id !== state.data.gameId) navigate(home + '/solo', { state: { owner, play: state.data.gameId }, replace: !!id });
    } catch (e) {
      if (live.current) {
        setMsg(codeOf(e) === 'CHAIN_NO_TOPIC' ? t('chain.noTopic') : errMsg(e));
        if (id) void refresh();
      }
    } finally {
      locked.current = false;
      if (live.current) setBusy(false);
    }
  }
  return (
    <>
      {msg && <p role="alert">{msg}</p>}
      {id && g?.gameId === id ? (
        <>
          <Board game={g} busy={busy} feedback={feedback} onPick={(n) => void play(n)} onRefresh={refresh} />
          <div className="chain-actions">
            {g.finished && (
              <button className="btn" disabled={busy} onClick={() => void play()}>
                {t('chain.again')}
              </button>
            )}
            <Link
              className="btn btn-ghost"
              to={home + '/solo'}
              onClick={() => {
                void api.post('/game/' + id + '/exit').catch(() => {});
                setGame(null);
              }}
            >
              {t('chain.lobby')}
            </Link>
          </div>
        </>
      ) : (
        <section className="card">
          <h2>{t('chain.solo')}</h2>
          <p>{t('chain.soloRule')}</p>
          <button className="btn" disabled={busy} onClick={() => void play()}>
            {t('chain.start')}
          </button>
        </section>
      )}
    </>
  );
}
function Multi({ identityKey }: { identityKey: string }) {
  const { t } = useTranslation(),
    key = 'chain:room:' + identityKey;
  const [r, setRoom] = useState<Room | null>(null),
    [code, setCode] = useState(''),
    [msg, setMsg] = useState(''),
    [feedback, setFeedback] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
    [queued, setQueued] = useState(false),
    [connected, setConnected] = useState(false);
  const roomId = useRef<string | null>(sessionStorage.getItem(key)),
    ticket = useRef<string | null>(null),
    live = useRef(true),
    locked = useRef(false),
    syncing = useRef(false);
  const refreshPending = useRef(false);
  const lastSync = useRef(0);
  const pendingGuess = useRef<{ game: string; turn: number; playerId: number; requestId: string } | null>(
    null,
  );
  const [dialog, prompt] = useOccupiedRoomPrompt();
  const forget = useCallback(() => {
    roomId.current = null;
    sessionStorage.removeItem(key);
    setRoom(null);
    setFeedback(null);
  }, [key]);
  const adopt = useCallback(
    (v: Room) => {
      if (!live.current) return;
      lastSync.current = Date.now();
      roomId.current = v.id;
      sessionStorage.setItem(key, v.id);
      ticket.current = null;
      setQueued(false);
      setRoom((old) =>
        old?.id === v.id &&
        (old.revision > v.revision || (old.revision === v.revision && old.serverTime > v.serverTime))
          ? old
          : v,
      );
    },
    [key],
  );
  const refresh = useCallback(async () => {
    const id = roomId.current;
    if (!id) return;
    if (syncing.current) {
      refreshPending.current = true;
      return;
    }
    syncing.current = true;
    try {
      do {
        refreshPending.current = false;
        lastSync.current = Date.now();
        const v = await roomAction<Room>('chain:state', { id });
        if (!live.current || roomId.current !== id) return;
        adopt(v);
      } while (refreshPending.current);
    } catch (e) {
      if (live.current && roomId.current === id) {
        if (codeOf(e) === 'GAME_NOT_FOUND') forget();
        else setMsg(errMsg(e));
      }
    } finally {
      syncing.current = false;
    }
  }, [adopt, forget]);
  const handleError = async (e: unknown) => {
    const ref = occupiedOf(e);
    if (ref) {
      await prompt(ref);
      return;
    }
    setMsg(
      codeOf(e) === 'CHAIN_NO_TOPIC'
        ? t('chain.noTopic')
        : codeOf(e) === 'CHAIN_CLOCK_RUNNING'
          ? t('chain.running')
          : errMsg(e),
    );
  };
  useEffect(() => {
    live.current = true;
    const socket = getSocket();
    const resume = async () => {
      setConnected(true);
      if (roomId.current) {
        void refresh();
        return;
      }
      try {
        const v = await roomAction<{ id?: string }>('chain:resume', {});
        if (live.current && v.id && !roomId.current) {
          roomId.current = v.id;
          void refresh();
        }
      } catch {
        /* next connection retries */
      }
    };
    const off = () => setConnected(false);
    const changed = (v: { id: string }) => {
      if (roomId.current === v.id) void refresh();
    };
    const found = (v: { game: string; roomId: string }) => {
      if (v.game === 'cs-chain' && live.current) {
        roomId.current = v.roomId;
        void refresh();
      }
    };
    const onVisible = () => {
      if (document.hidden || !socket.connected || !roomId.current) return;
      if (Date.now() - lastSync.current < RESYNC_THROTTLE_MS) return;
      void refresh();
    };
    socket.on('connect', resume);
    socket.on('disconnect', off);
    socket.on('chain:changed', changed);
    socket.on('chain:roster-changed', refresh);
    socket.on('room-kernel:found', found);
    document.addEventListener('visibilitychange', onVisible);
    if (socket.connected) void resume();
    const timer = setInterval(() => {
      if (!document.hidden && socket.connected && roomId.current) void refresh();
    }, SAFETY_FALLBACK_MS);
    return () => {
      live.current = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      socket.off('connect', resume);
      socket.off('disconnect', off);
      socket.off('chain:changed', changed);
      socket.off('chain:roster-changed', refresh);
      socket.off('room-kernel:found', found);
      if (roomId.current) void roomAction('chain:unwatch', { id: roomId.current }).catch(() => {});
      if (ticket.current) void roomAction('chain:cancel', { ticket: ticket.current }).catch(() => {});
    };
  }, [refresh]);
  async function pair(id: string, renew: boolean) {
    const v = await roomAction<{ id?: string; queued?: boolean }>('chain:queue', { ticket: id, renew });
    if (!live.current || ticket.current !== id) return;
    if (v.id) {
      roomId.current = v.id;
      await refresh();
    } else setQueued(true);
  }
  useEffect(() => {
    if (!queued) return;
    let active = true,
      inFlight = false;
    const timer = setInterval(() => {
      const id = ticket.current;
      if (!id || inFlight) return;
      inFlight = true;
      pair(id, true)
        .catch((e) => {
          if (active && ticket.current === id) {
            setMsg(errMsg(e));
            ticket.current = null;
            setQueued(false);
          }
        })
        .finally(() => {
          inFlight = false;
        });
    }, 4000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [queued, refresh]);
  async function run(work: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setMsg('');
    try {
      await work();
    } catch (e) {
      if (live.current) {
        await handleError(e);
        void refresh();
      }
    } finally {
      locked.current = false;
      if (live.current) setBusy(false);
    }
  }
  function action(action: string, options: Record<string, unknown> = {}) {
    if (!r) return;
    void run(async () => {
      const v = await roomAction<Room | null>('chain:action', {
        id: r.id,
        round: r.round,
        action,
        ...options,
      });
      if (!live.current) return;
      pendingGuess.current = null;
      if (v) {
        adopt(v);
        setFeedback(v.feedback ?? null);
      } else forget();
    });
  }
  const me = r?.seats.find((s) => s.me),
    host = r?.seats[0]?.me;
  return (
    <>
      {dialog}
      {msg && <p role="alert">{msg}</p>}
      {!r ? (
        <section className="card">
          <h2>{t('chain.multi')}</h2>
          <p>{t('chain.multiRule')}</p>
          <div className="chain-actions">
            {queued ? (
              <>
                <span role="status">{t('chain.queue')}</span>
                <button
                  className="btn"
                  onClick={() =>
                    void run(async () => {
                      const old = ticket.current;
                      ticket.current = null;
                      setQueued(false);
                      await roomAction('chain:cancel', { ticket: old });
                    })
                  }
                >
                  {t('chain.cancel')}
                </button>
              </>
            ) : (
              <>
                <button
                  className="btn"
                  disabled={busy || !connected}
                  onClick={() =>
                    void run(async () => {
                      const id = requestId();
                      ticket.current = id;
                      await pair(id, false);
                    })
                  }
                >
                  {t('chain.match')}
                </button>
                <button
                  className="btn"
                  disabled={busy || !connected}
                  onClick={() =>
                    void run(async () => adopt(await roomAction<Room>('chain:create', { id: requestId() })))
                  }
                >
                  {t('chain.create')}
                </button>
                <input
                  aria-label={t('chain.code')}
                  placeholder={t('chain.code')}
                  inputMode="numeric"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                />
                <button
                  className="btn"
                  disabled={busy || !connected || !/^\d{5}$/.test(code)}
                  onClick={() => void run(async () => adopt(await roomAction<Room>('chain:join', { code })))}
                >
                  {t('chain.join')}
                </button>
              </>
            )}
          </div>
        </section>
      ) : (
        <>
          {!connected && <p role="status">{t('chain.disconnected')}</p>}
          {r.game ? (
            <Board
              game={r.game}
              busy={busy || !connected}
              feedback={feedback}
              onRefresh={refresh}
              onPick={(playerId) => {
                const g = r.game!;
                let attempt = pendingGuess.current;
                if (
                  !attempt ||
                  attempt.game !== g.gameId ||
                  attempt.turn !== g.turn ||
                  attempt.playerId !== playerId
                )
                  attempt = pendingGuess.current = {
                    game: g.gameId,
                    turn: g.turn,
                    playerId,
                    requestId: requestId(),
                  };
                action('guess', {
                  gameId: g.gameId,
                  guess: { playerId, turn: g.turn, requestId: attempt.requestId },
                });
              }}
            />
          ) : (
            <section className="card">
              <h2>{t('chain.' + r.scene)}</h2>
              {r.code && <RoomCodeShare code={r.code} />}
              <p>
                {r.phase === 'confirm' ? (
                  <>
                    {t('chain.confirm')} · <ConfirmClock room={r} />
                  </>
                ) : (
                  t('chain.waiting')
                )}
              </p>
              <ul>
                {r.seats.map((s, i) => (
                  <li key={i}>
                    {s.name} · {t('chain.' + (s.online ? (s.ready ? 'ready' : 'notReady') : 'offline'))}
                  </li>
                ))}
              </ul>
            </section>
          )}
          <div className="chain-actions">
            {r.phase === 'waiting' && host ? (
              <button
                className="btn"
                disabled={busy || !connected || !r.seats[1]?.ready || !r.seats[1]?.online}
                onClick={() => action('start')}
              >
                {t('chain.begin')}
              </button>
            ) : (
              ['waiting', 'confirm'].includes(r.phase) && (
                <button
                  className="btn"
                  disabled={busy || !connected}
                  onClick={() => action('ready', { wanted: !me?.ready })}
                >
                  {t('chain.' + (me?.ready ? 'unready' : 'ready'))}
                </button>
              )
            )}
            {r.phase === 'finished' && (
              <button
                className="btn"
                disabled={busy || !connected}
                onClick={() => action('vote', { wanted: !me?.vote })}
              >
                {t('chain.' + (me?.vote ? 'unvote' : 'vote'))} · {r.seats.filter((s) => s.vote).length}/2
              </button>
            )}
            {r.phase !== 'playing' && (
              <button className="btn btn-ghost" disabled={busy || !connected} onClick={() => action('leave')}>
                {t('chain.leave')}
              </button>
            )}
          </div>
        </>
      )}
    </>
  );
}
export default function ChainPage() {
  const { t } = useTranslation(),
    [params] = useSearchParams(),
    { scene } = useParams(),
    { state } = useLocation(),
    user = useAuth((s) => s.user?.id ?? 'guest'),
    initialized = useAuth(s => s.initialized);
  if (!initialized && hasAuthHint()) return <p role="status">{t('common.loading')}</p>;
  if (params.has('scene') || params.has('play')) {
    const old = params.get('scene') ?? scene;
    const target = old === 'solo' || old === 'multi' ? home + '/' + old : home;
    return <Navigate replace to={target} state={{ owner: user, play: params.get('play') }} />;
  }
  return (
    <Page
      title={t('chain.title')}
      icon={<Link2 size={18} />}
      className="chain-page"
      actions={
        <Link className="btn btn-ghost btn-sm" to={scene ? home : '/entertainment'}>
          <ArrowLeft size={16} />
          {t('chain.back')}
        </Link>
      }
    >
      <div className="chain-wrap">
        {scene === 'solo' ? (
          <Solo key={user} owner={user} id={state?.owner === user ? state.play ?? null : null} />
        ) : scene === 'multi' ? (
          <Multi key={user} identityKey={String(user)} />
        ) : (
          <div className="chain-menu">
            {(['solo', 'multi'] as const).map((s) => (
              <MenuCard
                key={s}
                to={home + '/' + s}
                label={t('chain.' + s)}
                description={t('chain.' + s + 'Rule')}
                icon={s === 'solo' ? <Timer /> : <Users />}
                color="#85a454"
              />
            ))}
          </div>
        )}
        <Link className="btn btn-ghost" to="/stats?variant=cs-chain">
          {t('chain.allRecords')}
        </Link>
      </div>
    </Page>
  );
}
