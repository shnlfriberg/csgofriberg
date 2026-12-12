import { useEffect } from 'react';
import { getSocket } from '../api/socket';

type DailyMode = 'classicDaily' | 'locationDaily' | 'timelineDaily' | 'gridDaily' | 'cardDaily';
const idleMs = 5 * 60_000;

/** Only the visible play screen reports activity. This never renews a game or submits an answer. */
export function useDailyPresence(mode: DailyMode, gameId: string | null | undefined) {
  useEffect(() => {
    if (!gameId) return;
    const socket = getSocket();
    let present = false;
    let pageHidden = false;
    let lastActivity = Date.now();
    let idleTimer: number | undefined;
    function leave() {
      if (present && socket.connected) socket.emit('presence:daily', null);
      present = false;
    }
    function pulse() {
      if (pageHidden || document.hidden || Date.now() - lastActivity >= idleMs) return leave();
      if (!socket.connected) return;
      socket.emit('presence:daily', { mode, gameId });
      present = true;
    }
    function activity() {
      if (document.hidden || pageHidden) return;
      lastActivity = Date.now();
      if (!present) pulse();
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(leave, idleMs);
    }
    function visibility() {
      if (document.hidden) leave();
      else activity();
    }
    function hide() { pageHidden = true; leave(); }
    function show() { pageHidden = false; activity(); }
    const inputs = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'input'];
    for (const event of inputs) window.addEventListener(event, activity, { capture: true, passive: true });
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', show);
    socket.on('connect', pulse);
    const interval = window.setInterval(pulse, 60_000);
    activity();
    return () => {
      window.clearTimeout(idleTimer);
      window.clearInterval(interval);
      socket.off('connect', pulse);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', show);
      for (const event of inputs) window.removeEventListener(event, activity, true);
      leave();
    };
  }, [mode, gameId]);
}
