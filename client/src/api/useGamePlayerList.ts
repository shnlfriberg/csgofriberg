import { useEffect, useRef, useState } from 'react';
import { errMsg } from './client';
import {
  getCachedGamePlayerList,
  getGamePlayerList,
  subscribeGamePlayerList,
  type GamePlayer,
} from './playerList';

const empty: GamePlayer[] = [];

export function useGamePlayerList(scope: 'gridRoster' | 'chainGame', key?: string, revision?: number) {
  const [attempt, setAttempt] = useState(0);
  const token = [scope, key, revision, attempt].join(':');
  const cachedPlayers = key ? getCachedGamePlayerList(scope, key) : null;
  const [result, setResult] = useState<{ token: string; players?: GamePlayer[]; error?: string }>(() =>
    cachedPlayers ? { token, players: cachedPlayers } : { token: '' },
  );
  const request = useRef<{ token: string; promise: Promise<GamePlayer[]> } | null>(null);

  useEffect(() => {
    if (!key) return;
    let live = true;
    const unsubscribe = subscribeGamePlayerList(scope, key, (players) => {
      if (live) setResult({ token, players });
    });
    if (request.current?.token !== token) {
      request.current = { token, promise: getGamePlayerList(scope, key) };
    }
    request.current.promise.then(
      (players) => { if (live) setResult({ token, players }); },
      (e) => {
        if (live && !getCachedGamePlayerList(scope, key)) {
          setResult({ token, error: errMsg(e) });
        }
      },
    );
    return () => {
      live = false;
      unsubscribe();
    };
  }, [scope, key, token]);

  const current = result.token === token
    ? result
    : cachedPlayers
      ? { token, players: cachedPlayers }
      : undefined;

  return {
    players: current?.players ?? empty,
    error: current?.error,
    loading: !!key && !current,
    retry: () => setAttempt((n) => n + 1),
  };
}
