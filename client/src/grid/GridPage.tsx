import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, CalendarDays, Gamepad2, Grid3X3, History, Play } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import { api, errMsg } from '../api/client';
import { ensureGuestSession, hasAuthHint } from '../api/session';
import MenuCard from '../components/MenuCard';
import GameRules from '../components/GameRules';
import OptionGroup from '../components/OptionGroup';
import Page from '../components/Page';
import { useAuth } from '../store/auth';
import { read, write } from '../timeline-sort/types';
import Board from './Board';
import { gridDifficulty, type Difficulty } from './Difficulty';
import type { Game } from './types';
import './grid.css';

function Setup({ scene, difficulty, selectionKey }: { scene: Game['mode']; difficulty: Difficulty; selectionKey: string }) {
  const { t } = useTranslation(), [, setParams] = useSearchParams();
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [days, setDays] = useState<string[]>([]);
  const live = useRef(true), starting = useRef(false);
  useEffect(() => {
    live.current = true;
    let active = true;
    if (scene === 'daily') {
      async function loadDays() {
        if (!hasAuthHint()) await ensureGuestSession();
        if (!active) return;
        const { data } = await api.get<{ today: string; days: string[] }>('/grid/days?difficulty=' + difficulty);
        if (active) setDays(data.days.filter(day => day !== data.today));
      }
      loadDays().catch(e => { if (active) setError(errMsg(e)); });
    }
    return () => { active = false; live.current = false; };
  }, [scene, difficulty]);
  async function start() {
    if (starting.current) return;
    starting.current = true;
    setBusy(true);
    setError('');
    try {
      if (!hasAuthHint()) await ensureGuestSession();
      if (!live.current) return;
      const { data } = await api.post<Game>('/game/start', { variant: 'grid', mode: scene, difficulty });
      if (live.current) {
        write(selectionKey, difficulty);
        setParams({ scene, difficulty, play: data.gameId });
      }
    } catch (e) {
      if (live.current) setError((e as { response?: { data?: { code?: string } } }).response?.data?.code === 'GRID_NO_PUZZLE'
        ? t('grid.noPuzzle') : errMsg(e));
    } finally {
      starting.current = false;
      if (live.current) setBusy(false);
    }
  }
  return <>
    <section className="card ent-solo-setup">
      <OptionGroup label={t('grid.difficulty')} options={['beginner', 'normal'] as const} value={difficulty}
        disabled={busy} format={value => t('grid.' + value)} onChange={value => {
          write(selectionKey, value);
          setParams({ scene, difficulty: value }, { replace: true });
        }} />
      <p className="muted">{t('grid.' + difficulty + 'Pool')}</p>
      <p className="muted">{t(scene === 'daily' ? 'grid.dailyRules' : 'grid.practiceRules')}</p>
      {error && <p role="alert">{error}</p>}
      <button className="btn btn-green btn-lg" disabled={busy} onClick={() => void start()}>
        <Play size={16} />{t(busy ? 'game.starting' : 'timeline.start')}
      </button>
    </section>
    {days.length > 0 && <nav className="grid-days" aria-label={t('grid.history')}>
      <span>{t('grid.history')}</span>
      {days.map(day => <Link key={day} className="btn btn-sm" to={'?day=' + day + '&difficulty=' + difficulty}>{day.slice(5)}</Link>)}
    </nav>}
  </>;
}

export default function GridPage() {
  const { t } = useTranslation(), [params] = useSearchParams();
  const identity = useAuth(s => s.user?.id ?? 'guest');
  const sceneParam = params.get('scene');
  const day = params.get('day'), replay = params.get('replay'), play = params.get('play');
  const scene = day || sceneParam === 'daily' ? 'daily' : sceneParam === 'practice' ? 'practice' : null;
  const selectionKey = 'grid:selection:' + identity + ':' + scene;
  const difficulty = gridDifficulty(params.get('difficulty') ?? read(selectionKey));
  if (day || replay || (scene && play)) return <Board key={[identity, scene, difficulty, day, replay, play].join('|')}
    scene={scene ?? 'practice'} difficulty={difficulty} day={day} replay={replay} gameId={day || replay ? null : play} />;
  const backLabel = t(scene ? 'grid.title' : 'location.entertainment');
  return <Page title={t('grid.title') + (scene ? ' · ' + t('grid.' + scene) : '')} icon={<Grid3X3 size={22} />} className="ent-page"
    actions={<Link className="btn btn-ghost btn-sm" to={scene ? '/entertainment/grid' : '/entertainment'} aria-label={backLabel}>
      <ArrowLeft size={16} /><span className="btn-text">{backLabel}</span></Link>}>
    {scene ? <Setup key={[identity, scene, difficulty].join(':')} scene={scene} difficulty={difficulty} selectionKey={selectionKey} /> : <>
      <p className="muted single-lobby-subtitle">{t('grid.intro')}</p>
      <div className="menu-grid ent-menu-grid">
        <MenuCard to="?scene=practice" icon={<Gamepad2 size={22} />} label={t('grid.practice')}
          description={t('grid.practiceIntro')} color="#74e38f" />
        <MenuCard to="?scene=daily" icon={<CalendarDays size={22} />} label={t('grid.daily')}
          description={t('grid.dailyIntro')} color="#f25f5c" />
      </div>
      <div className="grid-days"><GameRules variant="grid" /><Link className="btn btn-ghost btn-sm" to="/stats?variant=grid"><History size={16} />{t('grid.career')}</Link></div>
    </>}
  </Page>;
}
