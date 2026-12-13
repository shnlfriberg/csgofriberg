import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Check, EyeOff, Grid3X3, Home, Lightbulb, LogOut, Plus, RotateCcw, Share2, X } from 'lucide-react';
import { api, errMsg } from '../../../client/src/api/client';
import { playerPhotoUrl } from '../../../client/src/api/playerList';
import { useGamePlayerList } from '../../../client/src/api/useGamePlayerList';
import { ensureGuestSession, hasAuthHint } from '../../../client/src/api/session';
import { useAuth } from '../../../client/src/store/auth';
import Page from '../../../client/src/components/Page';
import { useConfirm } from '../../../client/src/components/ConfirmDialog';
import { useDailyPresence } from '../../../client/src/hooks/useDailyPresence';
import type { Difficulty } from './Difficulty';
import { requestId } from '../../../client/src/utils/requestId';
import { Clue, clue, help } from './Clue';
import PlayerPicker from './PlayerPicker';
import type { Details, Game, Header, Summary } from './types';
import '../../../client/src/styles/entertainment.css';
import './grid.css';

function Popup({ title, close, children }: { title: string; close: () => void; children: React.ReactNode }) {
  const el = useRef<HTMLDialogElement>(null),
    { t } = useTranslation();
  useLayoutEffect(() => {
    const dialog = el.current;
    if (dialog && !dialog.open) dialog.showModal();
    dialog?.querySelector<HTMLInputElement>('input[role="combobox"]')?.focus({ preventScroll: true });
    return () => {
      if (dialog?.open) dialog.close?.();
    };
  }, []);
  return (
    <dialog
      className="grid-dialog"
      ref={el}
      aria-label={title}
      onCancel={close}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
          e.preventDefault();
          close();
        }
      }}
      onClick={(e) => {
        if (e.target === el.current) close();
      }}
    >
      <div>
        <header>
          <h2>{title}</h2>
          <button type="button" className="btn btn-ghost" aria-label={t('common.close')} onClick={close}>
            <X size={18} />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}
function Breakdown({ g }: { g: Game }) {
  const { t } = useTranslation(),
    [hist, setHist] = useState<{ scores: number[]; total: number }>(),
    [summary, setSummary] = useState<Summary>();
  useEffect(() => {
    let live = true;
    Promise.all([
      api.get('/grid/distribution/' + g.day + '?difficulty=' + g.difficulty),
      api.get('/stats/me?variant=grid&difficulty=' + g.difficulty),
    ])
      .then(([a, b]) => {
        if (live) {
          setHist(a.data);
          setSummary(b.data);
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [g.day, g.difficulty]);
  return (
    <section className="grid-breakdown">
      {summary && (
        <div className="grid-totals">
          {(['days', 'streak', 'best'] as const).map((k) => (
            <div key={k}>
              <strong>{summary[k]}</strong>
              <span>{t('grid.' + k)}</span>
            </div>
          ))}
        </div>
      )}
      {hist && (
        <>
          <h3>{t('grid.distribution')}</h3>
          <div className="grid-dist">
            {hist.scores.map((n, i) => (
              <div key={i} title={i + '/9 · ' + n}>
                <small>{hist.total ? Math.round((100 * n) / hist.total) : 0}%</small>
                <i style={{ height: Math.max(2, (56 * n) / Math.max(1, ...hist.scores)) }} />
                <span>{i}/9</span>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
export default function Board({
  gameId,
  scene,
  day,
  replay,
  difficulty,
  backTo,
}: {
  backTo?: string;
  scene: Game['mode'];
  gameId: string | null;
  difficulty: Difficulty;
  day: string | null;
  replay: string | null;
}) {
  const { t } = useTranslation(),
    confirm = useConfirm(),
    navigate = useNavigate();
  const setup = '/entertainment/grid/' + scene;
  const owner = useAuth(s => s.user?.id ?? 'guest');
  const [g, setGame] = useState<Game>(),
    [err, setErr] = useState(''),
    [busy, setBusy] = useState(false),
    [request, setRequest] = useState(0),
    [closed, setClosed] = useState(false);
  const [cell, setCell] = useState<number | null>(null),
    [header, setHeader] = useState<Header | null>(null),
    [detail, setDetail] = useState<Details>(),
    [detailErr, setDetailErr] = useState('');
  const [hide, setHide] = useState(false),
    [copied, setCopied] = useState(false);
  const [detailsAttempt, retryDetails] = useState(0);
  const translate = useRef(t);
  translate.current = t;
  const alive = useRef(true),
    sending = useRef(false);
  const stateUrl = '/game/' + encodeURIComponent(gameId ?? '') + '/state';
  useDailyPresence('gridDaily', gameId && !day && !replay && !closed && g?.gameId === gameId &&
    g.mode === 'daily' && !g.finished ? gameId : null);
  const closeBoard = useCallback(() => {
    setClosed(true);
    setGame(undefined);
    setCell(null);
    setHeader(null);
    setErr(translate.current('grid.closed'));
  }, []);
  const reportError = useCallback((error: unknown) => {
    const code = (error as { response?: { data?: { code?: string } } }).response?.data?.code;
    if (gameId && code === 'GAME_NOT_FOUND') closeBoard();
    else setErr(errMsg(error));
  }, [gameId, closeBoard]);
  useEffect(() => {
    let live = true;
    alive.current = true;
    const url = replay
      ? '/stats/games/' + encodeURIComponent(replay) + '/replay?variant=grid'
      : day ? '/grid/archive/' + encodeURIComponent(day) + '?difficulty=' + difficulty : stateUrl;
    async function load() {
      if (!hasAuthHint()) await ensureGuestSession();
      if (!live) return;
      const { data } = await api.get<Game>(url);
      if (!live) return;
      if (data.variant !== 'grid' || (gameId && (data.mode !== scene || data.difficulty !== difficulty))) closeBoard();
      else setGame(data);
    }
    setErr('');
    load().catch(e => { if (live) reportError(e); });
    return () => {
      live = false;
      alive.current = false;
    };
  }, [day, replay, gameId, scene, difficulty, stateUrl, request, reportError, closeBoard]);
  useEffect(() => {
    if (!gameId || !g || g.finished) return;
    let live = true;
    let lastSync = 0;
    const refresh = (force = false) => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (!force && now - lastSync < 1500) return;
      lastSync = now;
      api
        .get<Game>('/game/' + g.gameId + '/state')
        .then((r) => {
          if (live) setGame((prev) => (!prev || r.data.version >= prev.version ? r.data : prev));
        })
        .catch(e => { if (live) reportError(e); });
    };
    const onPassiveSync = () => refresh(false);
    window.addEventListener('focus', onPassiveSync);
    document.addEventListener('visibilitychange', onPassiveSync);
    const deadline = g.expiresAt ?? (g.day ? Date.parse(g.day + 'T00:00:00+08:00') + 86400000 : null);
    const timeout = deadline ? window.setTimeout(() => refresh(true), Math.max(100, deadline - Date.now() + 150)) : undefined;
    return () => {
      live = false;
      window.removeEventListener('focus', onPassiveSync);
      document.removeEventListener('visibilitychange', onPassiveSync);
      clearTimeout(timeout);
    };
  }, [gameId, g?.gameId, g?.finished, g?.day, g?.expiresAt, reportError]);
  useEffect(() => {
    if (!g?.finished || cell === null || hide) return;
    let live = true;
    setDetail(undefined);
    setDetailErr('');
    const target = day ? '/archive/' + day : '/games/' + g.gameId;
    api
      .get('/grid' + target + '/cells/' + cell + '?difficulty=' + difficulty)
      .then((r) => {
        if (live) setDetail(r.data);
      })
      .catch((e) => {
        if (live) setDetailErr(errMsg(e));
      });
    return () => {
      live = false;
    };
  }, [g?.finished, g?.gameId, cell, day, hide, detailsAttempt, difficulty]);
  async function act(action: 'guess' | 'giveup' | 'restart' | 'exit', playerId?: number, destination = setup) {
    if (sending.current) return;
    if (!g || !gameId || (action === 'exit' && (g.finished || g.mode === 'daily'))) {
      if (action === 'exit') navigate(destination, { state: destination === setup ? { difficulty } : null });
      return;
    }
    sending.current = true;
    setBusy(true);
    setErr('');
    const base = '/game/' + g.gameId;
    try {
      if (action !== 'guess' && !g.finished) {
        const title = t(action === 'restart' ? 'game.restart' : action === 'exit' ? 'common.exitGame' : 'grid.giveup');
        const message = t(action === 'restart' ? 'grid.restartPractice' : action === 'exit' ? 'grid.exitPractice'
          : g.mode === 'daily' ? 'grid.giveupDaily' : 'grid.sure');
        if (!await confirm({ title, message, confirmLabel: title, tone: action === 'exit' ? 'warning' : 'danger' }) || !alive.current) return;
      }
      if (action === 'exit') {
        await api.post(base + '/exit');
        if (alive.current) navigate(destination, { state: destination === setup ? { difficulty } : null });
      } else if (action === 'restart') {
        const { data } = await api.post<Game>(base + '/command', { action, version: g.version });
        if (alive.current) navigate(setup, { replace: true, state: { owner, difficulty, play: data.gameId } });
      } else {
        const { data } = await api.post<Game>(base + '/' + action, {
          version: g.version, requestId: requestId(), ...(action === 'guess' ? { cell, playerId } : {}),
        });
        if (alive.current) {
          setGame(prev => prev && prev.version > data.version ? prev : data);
          setCell(null);
        }
      }
    } catch (e) {
      if (!alive.current) return;
      reportError(e);
      try {
        const { data } = await api.get<Game>(stateUrl);
        if (alive.current) {
          setGame(prev => prev && prev.version > data.version ? prev : data);
          setCell(null);
        }
      } catch (stateError) {
        if (alive.current) reportError(stateError);
      }
    } finally {
      sending.current = false;
      if (alive.current) setBusy(false);
    }
  }
  async function share() {
    if (!g) return;
    const text = [
      t('grid.title') +
        ' · ' +
        (g.day ?? t('grid.practice')) +
        ' · ' +
        t('grid.' + g.difficulty) +
        ' · ' +
        g.score +
        '/9',
      ...[0, 1, 2].map((r) =>
        g.cells
          .slice(r * 3, r * 3 + 3)
          .map((m) => (m?.correct ? '🟩' : m ? '🟥' : '⬜'))
          .join(''),
      ),
    ].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setErr(text);
    }
  }
  const roster = useGamePlayerList('gridRoster', g?.rosterVersion);
  const rosterError = roster.error && (
    <p role="alert">{roster.error} <button type="button" className="btn btn-ghost btn-sm" onClick={roster.retry}>{t('grid.retry')}</button></p>
  );
  const name = (id: number) => roster.players.find(p => p.id === id)?.nickname ?? String(id);
  const activeHeader = cell !== null && g ? [g.headers[3 + Math.floor(cell / 3)], g.headers[cell % 3]] : [];
  return (
    <Page title={t('grid.title') + ' · ' + t('grid.' + (day || replay ? 'replay' : scene))} className="ent-page grid-page" icon={<Grid3X3 />}
      showHome={!gameId}
      actions={gameId ? <>
        {scene === 'practice' && g && <button type="button" className="btn btn-ghost btn-sm" aria-label={t('game.restart')} disabled={busy}
          onClick={() => void act('restart')}><RotateCcw size={15} /><span className="btn-text">{t('game.restart')}</span></button>}
        {g && !g.finished && <button type="button" className="btn btn-warning btn-sm" aria-label={t('grid.giveup')} disabled={busy}
          onClick={() => void act('giveup')}><Lightbulb size={15} /><span className="btn-text">{t('grid.giveup')}</span></button>}
        <button type="button" className="btn btn-ghost btn-sm" aria-label={t('common.exitGame')} disabled={busy}
          onClick={() => void act('exit')}><LogOut size={15} /><span className="btn-text">{t('common.exitGame')}</span></button>
        <button type="button" className="btn btn-ghost btn-sm" aria-label={t('common.home')} disabled={busy}
          onClick={() => void act('exit', undefined, '/')}><Home size={15} /><span className="btn-text">{t('common.home')}</span></button>
      </> : <Link className="btn btn-ghost btn-sm" aria-label={t(replay ? 'grid.career' : 'card.back')}
        to={backTo ?? (replay ? '/stats?variant=grid&difficulty=' + difficulty : setup)}
        state={backTo || replay ? null : { difficulty }}>
        <ArrowLeft size={16} /><span className="btn-text">{t(replay ? 'grid.career' : 'card.back')}</span></Link>}>
      <div className="grid-wrap">
        {cell === null && rosterError}
        {err && (
          <p role="alert">
            {err}{' '}
            {closed ? <Link className="btn" to={setup} state={{ difficulty }} replace>{t('card.back')}</Link>
              : <button type="button" className="btn" onClick={() => setRequest((v) => v + 1)}>{t('grid.retry')}</button>}
          </p>
        )}
        {!g && !err && <p>{t('grid.loading')}</p>}
        {g && (
          <>
            <div className="grid-toolbar">
              <div>
                <strong>
                  {t('grid.' + (day ? 'old' : g.mode))} · {t('grid.' + g.difficulty)}
                </strong>{' '}
                {g.day && <time>{g.day}</time>}
              </div>
              <label>
                <input
                  type="checkbox"
                  checked={hide}
                  onChange={(e) => {
                    setHide(e.target.checked);
                    setCell(null);
                  }}
                />
                <EyeOff size={15} />
                {t('grid.hide')}
              </label>
            </div>
            <div className="grid-play" aria-label={t('grid.title')}>
              <div className="grid-corner">
                <Grid3X3 size={22} />
                <strong>{g.score}/9</strong>
              </div>
              {g.headers.slice(0, 3).map((h) => (
                <Clue key={h.kind + h.value} h={h} onClick={() => setHeader(h)} />
              ))}
              {[0, 1, 2].map((row) => (
                <Fragment key={row}>
                  <Clue h={g.headers[row + 3]} onClick={() => setHeader(g.headers[row + 3])} />
                  {[0, 1, 2].map((col) => {
                    const i = row * 3 + col,
                      m = g.cells[i],
                      answer = g.answers?.[i],
                      showId = g.finished && !m?.correct ? answer?.[0] : m?.playerId;
                    const p = roster.players.find(p => p.id === showId);
                    return (
                      <button
                        type="button"
                        key={col}
                        className={'grid-cell ' + (m?.correct ? 'right' : m ? 'wrong' : '')}
                        disabled={busy || (!g.finished && m?.correct) || (g.finished && hide)}
                        aria-label={
                          clue(t, g.headers[row + 3]) +
                          ' × ' +
                          clue(t, g.headers[col]) +
                          (m ? ' · ' + t(m.correct ? 'grid.hit' : g.finished ? 'grid.incorrect' : 'grid.miss') : '')
                        }
                        onClick={() => {
                          setDetail(undefined);
                          setCell(i);
                        }}
                      >
                        {!hide && p?.hasPhoto && (
                          <img
                            className="grid-face"
                            alt=""
                            src={playerPhotoUrl(p.id, g.rosterVersion)}
                            width={64}
                            height={64}
                            loading="lazy"
                            decoding="async"
                          />
                        )}
                        {m ? (
                          <span className="grid-mark">
                            {m.correct ? <Check size={18} /> : <X size={18} />}
                          </span>
                        ) : !g.finished ? (
                          <Plus size={21} />
                        ) : null}
                        {!hide && p && <strong>{p.nickname}</strong>}
                        {!hide && g.finished && m && !m.correct && <small>✗ {name(m.playerId)}</small>}
                        {!hide && answer && answer.length > 1 && <small>+{answer.length - 1}</small>}
                        {hide && !m && <span>—</span>}
                      </button>
                    );
                  })}
                </Fragment>
              ))}
            </div>
            <div className="grid-status" aria-live="polite">
              <strong>
                {g.finished ? t('grid.score', { n: g.score }) : t('grid.guessCount', { n: g.guessCount })}
              </strong>
              {g.finished && <button type="button" className="btn" onClick={share}>
                <Share2 size={15} />{t(copied ? 'grid.copied' : 'grid.share')}
              </button>}
            </div>
            <p className="muted">{t(g.finished ? 'grid.hint' : 'grid.rules')}</p>
            {g.finished && gameId && g.mode === 'practice' && (
              <button type="button" className="btn btn-green" disabled={busy} onClick={() => void act('restart')}>
                <RotateCcw size={15} />{t('grid.next')}
              </button>
            )}
            {replay && !hide && g.guesses && <section className="grid-guesses">
              <h3>{t('grid.guesses')}</h3>
              {g.guesses.length ? <ol>{g.guesses.map((guess, i) => <li key={i}>
                <span>{t('grid.cellPosition', { row: Math.floor(guess.cell / 3) + 1, col: guess.cell % 3 + 1 })}</span>
                <strong>{name(guess.playerId)}</strong> · {t(guess.correct ? 'grid.hit' : 'grid.incorrect')}
              </li>)}</ol> : <p className="muted">{t('grid.noGuesses')}</p>}
            </section>}
            {g.finished && g.mode === 'daily' && <Breakdown g={g} />}
          </>
        )}
      </div>
      {header && (
        <Popup title={clue(t, header)} close={() => setHeader(null)}>
          <p>{help(t, header) || clue(t, header)}</p>
        </Popup>
      )}
      {cell !== null && g && (
        <Popup title={activeHeader.map((h) => clue(t, h)).join(' × ')} close={() => setCell(null)}>
          {activeHeader.map(
            (h) =>
              help(t, h) && (
                <p className="muted" key={h.kind + h.value}>
                  {help(t, h)}
                </p>
              ),
          )}
          {g.finished ? (
            <>
              {rosterError}
              <h3>{t('grid.answers')}</h3>
              {detailErr && (
                <p role="alert">
                  {detailErr} <button type="button" onClick={() => retryDetails((v) => v + 1)}>{t('grid.retry')}</button>
                </p>
              )}
              {detail?.total ? (
                <p>{t('grid.cellRate', { n: Math.round((100 * (detail.correct ?? 0)) / detail.total) })}</p>
              ) : null}
              {!detail && !detailErr && <p>{t('grid.loading')}</p>}
              {detail?.answers.map((a) => (
                <div className="grid-answer" key={a.playerId}>
                  <strong>{name(a.playerId)}</strong>
                  {detail.total ? <small>{Math.round((100 * a.count) / detail.total)}%</small> : null}
                  <div>
                    {a.reasons.map((r, i) => (
                      <span key={i}>
                        {clue(t, activeHeader[1 - i])}
                        {!['country', 'role', 'retired', 'team'].includes(activeHeader[1 - i].kind) &&
                          ' · ' + r.value}{' '}
                        {r.evidence?.map((ev) => (
                          <a
                            key={ev.source + ev.label}
                            href={ev.source}
                            target="_blank"
                            rel="noreferrer"
                            className="grid-evidence"
                          >
                            {ev.label}
                          </a>
                        ))}
                        {r.source && (
                          <a href={r.source} target="_blank" rel="noreferrer">
                            {t('grid.source')}
                          </a>
                        )}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </>
          ) : roster.loading ? <p>{t('grid.loading')}</p> : rosterError || (
            <PlayerPicker people={roster.players} rosterVersion={g.rosterVersion} busy={busy} onPick={(id) => void act('guess', id)} />
          )}
        </Popup>
      )}
    </Page>
  );
}
