import { useEffect, useRef, useState } from 'react';
import { errMsg } from './client';
import { getGamePlayerList, type GamePlayer } from './playerList';

const empty: GamePlayer[] = [];

export function useGamePlayerList(scope: 'gridRoster' | 'chainGame', key?: string, revision?: number) {
  const [result, setResult] = useState<{ token: string; players?: GamePlayer[]; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  const token = [scope, key, revision, attempt].join(':');
  const request = useRef<{ token: string; promise: Promise<GamePlayer[]> } | null>(null);
  useEffect(() => {
    if (!key) return;
    let live = true;
    if (request.current?.token !== token) request.current = { token, promise: getGamePlayerList(scope, key) };
    request.current.promise.then(
      players => { if (live) setResult({ token, players }); },
      e => { if (live) setResult({ token, error: errMsg(e) }); },
    );
    return () => { live = false; };
  }, [scope, key, token]);
  const current = result?.token === token ? result : undefined;
  return { players: current?.players ?? empty, error: current?.error, loading: !!key && !current,
    retry: () => setAttempt(n => n + 1) };
}
