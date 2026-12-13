import '../../../../client/src/styles/entertainment.css';
import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowLeft, CalendarDays, Database, Gamepad2, History, ListOrdered, LogOut, Play as PlayIcon, RotateCcw, Users } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import Page from '../../../../client/src/components/Page';
import GameRules from '../../../../client/src/components/GameRules';
import MenuCard from '../../../../client/src/components/MenuCard';
import { useConfirm } from '../../../../client/src/components/ConfirmDialog';
import { useAuth } from '../../../../client/src/store/auth';
import { api, errMsg } from '../../../../client/src/api/client';
import { ensureGuestSession, hasAuthHint } from '../../../../client/src/api/session';
import { Board } from '../Board';
import { SyncedBoard } from '../FriendBoard';
import { Friend } from '../Friend';
import { DailyBoard } from '../DailyBoard';
import { useDailyPresence } from '../../../../client/src/hooks/useDailyPresence';
import { DifficultySelect } from '../DifficultySelect';
import { HandSelect } from '../HandSelect';
import { TimelineDialog } from '../TimelineReplay';
import { PoolCounts } from '../PoolCounts';
import { HANDS, MODES, modeRuleLabel, read, write, timelineDraftKey, type Draft, type Game, type Hand, type Mode, type PoolSummary, type Scene } from '../types';
import '../timeline.css';

function prepareIdentity() {
  return hasAuthHint() ? Promise.resolve() : ensureGuestSession();
}

const dayLength = 24 * 3600000;
const beijingDay = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
function useDailyDate(enabled: boolean) {
  const [day, setDay] = useState(beijingDay);
  useEffect(() => {
    if (!enabled) return;
    let timer: number;
    function update() {
      setDay(beijingDay());
      window.clearTimeout(timer);
      timer = window.setTimeout(update, dayLength - (Date.now() + 8 * 3600000) % dayLength);
    }
    update();
    window.addEventListener('focus', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, [enabled]);
  return day;
}

function Solo({ identity, mode, hand, scene, choose }: {
  identity: string; mode: Mode; hand: Hand; scene: 'practice' | 'daily';
  choose: (selection: { mode: Mode; hand: Hand }) => void;
}) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [params, setParams] = useSearchParams();
  const playing = params.get('play') === '1';
  const [reset, setReset] = useState(0);
  const baseKey = ['timeline:active', identity, mode, scene].join(':');
  const key = baseKey + ':' + hand;
  const legacyKey = (mode === 'normal' && hand === 5) || (mode === 'hard' && hand === 7) ? baseKey : null;
  const [game, setGame] = useState<Game | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const beforeLeave = useRef<(() => Promise<void>) | null>(null);
  const alive = useRef(true),
    lock = useRef(false);
  function accept(next: Game) {
    if (!alive.current) return;
    write(key, next.gameId);
    setGame(next);
  }
  async function run(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      if (alive.current) {
        if (scene === 'practice' && (e as { response?: { data?: { code?: string } } }).response?.data?.code === 'GAME_NOT_FOUND') forget();
        setError(errMsg(e));
      }
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  }
  const prefix = scene === 'practice' ? '/game' : '/timeline-sort/daily';
  useEffect(() => {
    alive.current = true;
    let active = true;
    const savedKey = read(key) || !legacyKey ? key : legacyKey;
    const saved = read(savedKey);
    if (saved) {
      setBusy(true);
      api
        .get<Game>(prefix + '/' + saved + '/state')
        .then(({ data }) => {
          if (!active) return;
          if (data.mode === mode && scene === data.scene && (data.hand ?? data.cards.length) === hand && data.status !== 'abandoned') {
            accept(data);
            if (savedKey !== key) write(savedKey, null);
          } else {
            write(savedKey, null);
          }
        })
        .catch((e) => {
          if (active) {
            if (e.response?.data?.code === 'GAME_NOT_FOUND') write(savedKey, null);
            else setError(errMsg(e));
          }
        })
        .finally(() => {
          if (active) setBusy(false);
        });
    }
    return () => {
      active = false;
      alive.current = false;
    };
  }, [key, legacyKey, hand, mode, prefix, scene]);
  async function start() {
    await prepareIdentity();
    const { data } = await api.post<Game>(prefix + '/start', {
      mode,
      hand,
      ...(scene === 'practice' ? { variant: 'timeline-sort' } : {}),
    });
    accept(data);
  }
  function forget() {
    if (game) write(timelineDraftKey(identity, game), null);
    write(key, null);
    setGame(null);
  }
  const day = useDailyDate(scene === 'daily');
  const olderDaily = scene === 'daily' && game?.day && game.day !== day;
  useDailyPresence('timelineDaily', playing && scene === 'daily' && !olderDaily && game?.status === 'playing'
    ? game.gameId : null);
  async function recoverSolo() {
    if (!game) return;
    try {
      const { data } = await api.get<Game>(prefix + '/' + game.gameId + '/state');
      if (!alive.current) return;
      if (data.status === 'abandoned') forget();
      else accept(data);
    } catch (e) {
      if ((e as { response?: { data?: { code?: string } } }).response?.data?.code !== 'GAME_NOT_FOUND') throw e;
      if (alive.current) forget();
    }
  }
  async function control(action: 'exit' | 'restart') {
    if (!game) return;
    const active = game.status === 'playing';
    const practice = scene === 'practice';
    if (active && (practice || action === 'restart')) {
      const message = practice ? (action === 'exit' ? 'exitPractice' : 'restartPractice') : 'resetDaily';
      if (!await confirm({ title: t('timeline.' + action), confirmLabel: t('timeline.' + action),
        message: t('timeline.' + message), tone: 'warning' }) || !alive.current) return;
    }
    if (action === 'exit') {
      if (practice && active) {
        await beforeLeave.current?.();
        await api.post('/game/' + game.gameId + '/exit', {});
      }
      if (!alive.current) return;
      if (practice && !active) forget();
      setParams({ scene }, { replace: true });
    } else if (practice) {
      const next = await api.post<Game>('/game/' + game.gameId + '/command', { action: 'restart' });
      if (!alive.current) return;
      write(timelineDraftKey(identity, game), null);
      accept(next.data);
    } else {
      write(timelineDraftKey(identity, game), null);
      setReset(value => value + 1);
    }
  }
  const GameBoard = scene === 'practice' ? SyncedBoard : Board;
  return (
    <>
      {error && <p role="alert">{error}</p>}
      {!playing || !game ? (
        <section className="card ts-setup">
          <div className="ts-controls">
            <HandSelect hand={hand} onChange={hand => choose({ hand, mode })} disabled={busy} />
            <DifficultySelect mode={mode} onChange={mode => choose({ hand, mode })} disabled={busy} />
          </div>
          <p className="muted">{t(modeRuleLabel(mode, hand))}</p>
          {scene === 'daily' && <p className="muted">{t('timeline.sameDay')}</p>}
          <button disabled={busy} className="btn btn-green btn-lg" onClick={() => void run(async () => {
            if (!game || olderDaily || (scene === 'practice' && game.status === 'playing')) await start();
            if (alive.current) setParams({ scene, play: '1' });
          })}>
            <PlayIcon size={16} />{t(olderDaily ? 'timeline.latest' : 'timeline.start')}
          </button>
          {olderDaily && game?.status === 'playing' && <button className="btn" disabled={busy}
            onClick={() => setParams({ scene, play: '1' })}>{t('timeline.continueDay', { day: game.day })}</button>}
        </section>
      ) : (
        <>
          <GameBoard
            save={async (draft: Draft) => {
              try {
                return (await api.post<Draft | { closed: true }>('/game/' + game.gameId + '/command', { action: 'draft', ...draft })).data;
              } catch (e) {
                if ((e as { response?: { data?: { code?: string } } }).response?.data?.code === 'GAME_NOT_FOUND') return { closed: true as const };
                throw e;
              }
            }}
            beforeLeave={beforeLeave}
            recover={recoverSolo}
            key={game.gameId + ':' + reset}
            game={game}
            identity={identity}
            busy={busy}
            actions={<>
              {(scene === 'practice' || game.status === 'playing') &&
                <button className="btn btn-sm" disabled={busy} onClick={() => void run(() => control('restart'))}>
                  <RotateCcw size={15} />{t('timeline.restart')}
                </button>}
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void run(() => control('exit'))}>
                <LogOut size={15} />{t('timeline.exit')}
              </button>
            </>}
            onSubmit={(order, requestId) =>
              run(async () => {
                try {
                  accept(
                    (await api.post<Game>(prefix + '/' + game.gameId + '/guess', { order, requestId }))
                      .data,
                  );
                } catch (e) {
                  const state = await api.get<Game>(prefix + '/' + game.gameId + '/state');
                  accept(state.data);
                  if (state.data.status === 'playing') throw e;
                }
              })
            }
          >
            {scene === 'daily' && (game.result || olderDaily) && (
              <>
                {game.result && game.day && <DailyBoard day={game.day} mode={game.mode} hand={game.hand ?? hand} pageSize={5} />}
                {olderDaily && (
                  <button className="btn" disabled={busy} onClick={() => void run(start)}>
                    {t('timeline.latest')}
                  </button>
                )}
              </>
            )}
          </GameBoard>
        </>
      )}
    </>
  );
}

function Play({ scene, userId }: { scene: Scene; userId: number | null }) {
  const identity = String(userId ?? 'guest');
  const selectionKey = ['timeline:selection', identity, scene].join(':');
  const [selection, setSelection] = useState<{ mode: Mode; hand: Hand }>(() => {
    const [hand, mode] = read(selectionKey)?.split(':') ?? [];
    return { hand: HANDS.find((value) => String(value) === hand) ?? 5, mode: MODES.find((value) => value === mode) ?? 'normal' };
  });
  const { mode, hand } = selection;
  function choose(next: { mode: Mode; hand: Hand }) {
    write(selectionKey, [next.hand, next.mode].join(':'));
    setSelection(next);
  }
  const onModeChange = (mode: Mode) => choose({ mode, hand });
  const onHandChange = (hand: Hand) => choose({ mode, hand });
  if (scene === 'friend')
    return <Friend mode={mode} hand={hand} onModeChange={onModeChange} onHandChange={onHandChange} userId={userId} />;
  return <Solo key={[mode, hand].join(':')} identity={identity} mode={mode} hand={hand} scene={scene} choose={choose} />;
}

const scenes = [
  { scene: 'practice', icon: Gamepad2, color: '#74e38f', description: 'practiceIntro' },
  { scene: 'daily', icon: CalendarDays, color: '#f25f5c', description: 'dailyIntro' },
  { scene: 'friend', icon: Users, color: '#ffb64e', description: 'friendIntro' },
] as const;

export default function TimelineSort() {
  const { t } = useTranslation(),
    userId = useAuth((s) => s.user?.id ?? null);
  const [params] = useSearchParams();
  const scene = scenes.find(entry => entry.scene === params.get('scene'))?.scene;
  const inSoloGame = scene !== 'friend' && params.get('play') === '1';
  const backLabel = t(!scene ? 'location.entertainment' : inSoloGame ? 'card.back' : 'timeline.title');
  const backTo = !scene ? '/entertainment' : inSoloGame ? '?scene=' + scene : '?';
  const [bankOpen, setBankOpen] = useState(false);
  const [bankFailed, setBankFailed] = useState(false);
  const [bankRetry, setBankRetry] = useState(0);
  const [info, setInfo] = useState<(PoolSummary & {
    total: number;
    first?: string;
    last?: string;
    categories?: Record<string, number>;
  }) | null>(null);
  useEffect(() => {
    if (!bankOpen || info) return;
    let active = true;
    setBankFailed(false);
    prepareIdentity()
      .then(() => (active ? api.get('/timeline-sort/info') : undefined))
      .then((r) => {
        if (active && r) setInfo(r.data);
      })
      .catch(() => { if (active) setBankFailed(true); });
    return () => {
      active = false;
    };
  }, [bankOpen, bankRetry, info]);
  return (
    <Page
      title={scene ? t('timeline.title') + ' · ' + t('timeline.' + scene) : t('timeline.title')}
      icon={<ListOrdered size={22} />}
      className="ent-page"
      actions={
        <Link className="btn btn-ghost btn-sm" to={backTo} aria-label={backLabel}>
          <ArrowLeft size={16} /><span className="btn-text">{backLabel}</span>
        </Link>
      }
    >
      <div className="ts-page">
        {scene ? <Play key={[userId, scene].join(':')} scene={scene} userId={userId} /> : <>
          <p className="muted single-lobby-subtitle">{t('timeline.intro')}</p>
          <div className="menu-grid ent-menu-grid">
            {scenes.map(entry => <MenuCard key={entry.scene} to={'?scene=' + entry.scene} icon={<entry.icon size={22} />}
              label={t('timeline.' + entry.scene)} description={t('timeline.' + entry.description)} color={entry.color} />)}
          </div>
          <div className="ts-menu-footer">
            <GameRules variant="timeline-sort" />
            <Link className="btn btn-ghost btn-sm" to="/stats?variant=timeline-sort">
              <History size={16} />{t('timeline.history')}
            </Link>
            <button type="button" className="btn btn-ghost btn-sm" aria-haspopup="dialog" onClick={() => setBankOpen(true)}>
              <Database size={16} />{t('timeline.bankInfo')}
            </button>
            {bankOpen && <TimelineDialog title={t('timeline.bankInfo')} close={() => setBankOpen(false)}>
              {info ? <>
                {info.first && <p className="muted">{t('timeline.catalogMeta', { ...info })}</p>}
                <PoolCounts counts={info} />
                {info.categories && (
                  <dl className="player-stats-list">
                    {Object.entries(info.categories)
                      .sort((a, b) => b[1] - a[1])
                      .map(([category, count]) => (
                        <div key={category}>
                          <dt>{t('timeline.' + category)}</dt>
                          <dd>{count}</dd>
                        </div>
                      ))}
                  </dl>
                )}
              </> : bankFailed ? <p role="alert">{t('stats.loadFailed')} <button className="btn btn-ghost btn-sm" onClick={() => setBankRetry(n => n + 1)}>{t('timeline.retry')}</button></p>
                : <p role="status">{t('common.loading')}</p>}
            </TimelineDialog>}
          </div>
        </>}
      </div>
    </Page>
  );
}
