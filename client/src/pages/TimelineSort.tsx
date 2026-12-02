import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ListOrdered } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import Page from '../components/Page';
import { useAuth } from '../store/auth';
import { api, errMsg } from '../api/client';
import { ensureGuestSession, hasAuthHint } from '../api/session';
import { Board } from '../timeline-sort/Board';
import { Friend } from '../timeline-sort/Friend';
import { DailyBoard } from '../timeline-sort/DailyBoard';
import { DifficultySelect } from '../timeline-sort/DifficultySelect';
import { HandSelect } from '../timeline-sort/HandSelect';
import { PoolCounts } from '../timeline-sort/PoolCounts';
import { MODES, modeRuleLabel, read, write, type Game, type Hand, type Mode, type PoolSummary, type Scene } from '../timeline-sort/types';
import '../timeline-sort/timeline.css';

function prepareIdentity() {
  return hasAuthHint() ? Promise.resolve() : ensureGuestSession();
}

function Solo({ identity, mode, hand, scene }: { identity: string; mode: Mode; hand: Hand; scene: 'practice' | 'daily' }) {
  const { t } = useTranslation();
  const baseKey = ['timeline:active', identity, mode, scene].join(':');
  const key = baseKey + ':' + hand;
  const legacyKey = (mode === 'normal' && hand === 5) || (mode === 'hard' && hand === 7) ? baseKey : null;
  const [game, setGame] = useState<Game | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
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
      if (alive.current) setError(errMsg(e));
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
  return (
    <>
      {scene === 'daily' && <p>{t('timeline.sameDay')}</p>}
      {error && <p role="alert">{error}</p>}
      {!game ? (
        <>
          {!busy && <p className="muted">{t(modeRuleLabel(mode, hand))}</p>}
          <button disabled={busy} className="btn primary" onClick={() => void run(start)}>
            {t('timeline.start')}
          </button>
        </>
      ) : (
        <>
          {game.day && <strong>{game.day}</strong>}
          <Board
            key={game.gameId}
            game={game}
            identity={identity}
            busy={busy}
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
          />
          {scene === 'practice' ? (
            <button
              className="btn"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  if (game.status === 'playing') {
                    await api.post('/game/' + game.gameId + '/giveup', {});
                    if (alive.current) {
                      write(key, null);
                      setGame(null);
                    }
                  }
                  await start();
                })
              }
            >
              {t(game.result ? 'timeline.next' : 'timeline.replace')}
            </button>
          ) : (
            <>
              {game.result && game.day && <DailyBoard day={game.day} mode={game.mode} hand={game.hand ?? hand} />}
              {game.day !== new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10) && (
                <button className="btn" disabled={busy} onClick={() => void run(start)}>
                  {t('timeline.latest')}
                </button>
              )}
            </>
          )}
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
    return { hand: hand === '7' ? 7 : 5, mode: MODES.find((value) => value === mode) ?? 'normal' };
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
  return (
    <>
      <div className="ts-controls">
        <HandSelect hand={hand} onChange={onHandChange} />
        <DifficultySelect mode={mode} onChange={onModeChange} />
      </div>
      <Solo key={[mode, hand].join(':')} identity={identity} mode={mode} hand={hand} scene={scene} />
    </>
  );
}

export default function TimelineSort() {
  const { t } = useTranslation(),
    userId = useAuth((s) => s.user?.id ?? null);
  const [params] = useSearchParams();
  const [scene, setScene] = useState<Scene>(() =>
    params.get('scene') === 'friend' ? 'friend' : params.get('scene') === 'daily' ? 'daily' : 'practice',
  );
  const [info, setInfo] = useState<(PoolSummary & {
    total: number;
    first?: string;
    last?: string;
    categories?: Record<string, number>;
  }) | null>(null);
  useEffect(() => {
    let active = true;
    // A first visit must establish one guest cookie before the HTTP pool request and room socket use it.
    prepareIdentity()
      .then(() => active ? api.get('/timeline-sort/info') : undefined)
      .then((r) => {
        if (active && r) setInfo(r.data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  return (
    <Page
      title={t('timeline.title')}
      icon={<ListOrdered size={22} />}
      actions={
        <Link className="btn" to="/stats?variant=timeline-sort">
          {t('timeline.history')}
        </Link>
      }
    >
      <div className="ts-page">
        <p>{t('timeline.intro')}</p>
        {info?.first && <p className="muted">{t('timeline.catalogMeta', { ...info })}</p>}
        {info && (
          <details>
            <summary>{t('timeline.bankInfo')}</summary>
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
          </details>
        )}
        <div className="ts-controls">
          {(['practice', 'daily', 'friend'] as const).map((s) => (
            <button className="btn" aria-pressed={scene === s} key={s} onClick={() => setScene(s)}>
              {t('timeline.' + s)}
            </button>
          ))}
        </div>
        <Play key={[userId, scene].join(':')} scene={scene} userId={userId} />
      </div>
    </Page>
  );
}
