import { useEffect, useRef, useState, type ReactNode, type MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { roomAction } from '../../../client/src/api/roomKernel';
import { getSocket } from '../../../client/src/api/socket';
import { Board } from './Board';
import { read, write, type Draft, type Game } from './types';

const same = (a: string[], b: string[]) => a.length === b.length && a.every((key, i) => key === b[i]);

function restore(key: string, server: Draft): string[] | null {
  try {
    const value = JSON.parse(read(key) ?? 'null');
    // Older tabs stored an order locally before room drafts had revisions.
    const draft = Array.isArray(value) ? { revision: 0, order: value } : value;
    const matchesBase = draft?.revision === server.revision ||
      (draft?.revision + 1 === server.revision && Array.isArray(draft?.sent) && same(draft.sent, server.order));
    if (matchesBase && Array.isArray(draft.order) &&
      draft.order.length === server.order.length && new Set(draft.order).size === server.order.length &&
      draft.order.every((k: string) => server.order.includes(k)) && !same(draft.order, server.order)) return draft.order;
  } catch { /* Start with the server's order if browser storage is unavailable. */ }
  return null;
}

interface BoardProps {
  game: Game; identity: string; busy: boolean; children?: ReactNode; actions?: ReactNode;
  onSubmit: (order: string[], requestId: string) => Promise<void>;
}
type SaveDraft = (draft: Draft) => Promise<Draft | { closed: true }>;
export function FriendBoard({ roomId, round, deadline, recover, ...props }: BoardProps & {
  roomId: string; round: string; deadline: number; recover: () => Promise<void>;
}) {
  return <SyncedBoard {...props} deadline={deadline} recover={recover} useSocket
    save={draft => roomAction('timeline:draft', { id: roomId, round, gameId: props.game.gameId, ...draft })} />;
}

export function SyncedBoard({ game, deadline = Infinity, identity, busy, onSubmit, save, recover, beforeLeave, useSocket, actions, children }: BoardProps & {
  beforeLeave?: MutableRefObject<(() => Promise<void>) | null>;
  deadline?: number; useSocket?: boolean; save: SaveDraft; recover: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const key = ['timeline:draft', identity, game.gameId, game.release, game.rule].join(':');
  const [state] = useState(() => {
    const server = game.draft ?? { order: game.cards.map(c => c.key), revision: 0 };
    return { server, pending: restore(key, server), retry: null as Draft | null, inFlight: false, active: true };
  });
  const [order, setOrder] = useState(state.pending ?? state.server.order);
  const [unsaved, setUnsaved] = useState(Boolean(state.pending));
  const timer = useRef<number | undefined>(undefined);
  const flight = useRef<Promise<void> | null>(null);
  const saveError = useRef<unknown>(null);
  const flush = useRef<() => Promise<void>>(async () => {});
  function display() {
    write(key, state.pending ? JSON.stringify({ revision: state.server.revision, order: state.pending, sent: state.retry?.order }) : null);
    setOrder(state.pending ?? state.server.order);
    setUnsaved(Boolean(state.pending));
  }
  flush.current = async () => {
    const sent = state.retry?.order ?? state.pending;
    if (flight.current) return flight.current;
    if (!state.active || !sent || game.status !== 'playing' ||
        performance.now() >= deadline || (useSocket && !getSocket().connected)) return;
    state.inFlight = true;
    flight.current = send(sent);
    try { await flight.current; } finally { flight.current = null; }
  };
  async function send(sent: string[]) {
    saveError.current = null;
    state.retry ??= { revision: state.server.revision, order: sent };
    let backoff = 0;
    try {
      const saved = await save(state.retry);
      if (!state.active) return;
      state.retry = null;
      if ('closed' in saved) {
        state.pending = null;
        write(key, null);
        await recover();
        return;
      }
      if (saved.revision >= state.server.revision) state.server = saved;
      // On a conflict another tab already saved a newer order. Use its revision for the next edit.
      if (!same(state.server.order, sent) || state.pending === sent) state.pending = null;
      display();
    } catch (error) {
      saveError.current = error;
      backoff = 900;
    } finally {
      state.inFlight = false;
      if (state.active && state.pending && performance.now() < deadline) {
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => flush.current(), backoff);
      }
    }
  }
  useEffect(() => {
    if (!beforeLeave) return;
    beforeLeave.current = async () => {
      while (state.active && state.pending) {
        await flush.current();
        if (saveError.current) throw saveError.current;
      }
    };
    return () => { beforeLeave.current = null; };
  }, [state, beforeLeave]);
  useEffect(() => {
    state.active = true;
    const socket = useSocket ? getSocket() : null;
    const retry = () => flush.current();
    socket?.on('connect', retry);
    retry();
    return () => {
      state.active = false;
      window.clearTimeout(timer.current);
      socket?.off('connect', retry);
    };
  }, [state, useSocket]);
  useEffect(() => {
    if (game.status !== 'playing') {
      state.pending = null;
      write(key, null);
      setUnsaved(false);
    } else if (game.draft && game.draft.revision > state.server.revision && !state.inFlight) {
      const previousSave = state.retry && same(game.draft.order, state.retry.order);
      state.server = game.draft;
      if (!previousSave || (state.pending && same(state.pending, game.draft.order))) state.pending = null;
      state.retry = null;
      display();
      flush.current();
    }
  }, [game.status, game.draft, key, state]);
  function change(next: string[]) {
    if (performance.now() >= deadline || game.status !== 'playing') return;
    state.pending = next;
    display();
    flush.current();
  }
  const saving = unsaved && game.status === 'playing';
  return <Board game={game} identity={identity} busy={busy} actions={actions} onSubmit={onSubmit} draft={{ order, change }}>
    {(children || saving) ? <>{children}
      {saving && <small role="status">{t(useSocket ? 'timeline.draftSync' : 'timeline.savingSolo')}</small>}
    </> : null}
  </Board>;
}
