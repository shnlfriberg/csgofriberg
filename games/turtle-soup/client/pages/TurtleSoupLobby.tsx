import '../../../../client/src/styles/entertainment.css';
import '../styles/turtle-soup.css';
import GameRules from '../../../../client/src/components/GameRules';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Soup, Play, Check, ArrowLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import Page from '../../../../client/src/components/Page';
import { AVAILABLE_DIFFICULTIES } from '../../../../client/src/config/difficulties';
import { difficultyColor, difficultyDescription, difficultyIcon, difficultyLabel } from '../../../../client/src/utils/difficulty';
import { preloadIntentProps } from '../../../../client/src/routePreload';

const KEY = 'csgofriberg_soup_difficulty';
export default function TurtleSoupLobby() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [selected, setSelected] = useState(() => {
    try { return AVAILABLE_DIFFICULTIES.find((d) => d.key === localStorage.getItem(KEY))?.key ?? 'beginner'; }
    catch { return 'beginner'; }
  });
  return <Page title={t('soup.title')} icon={<Soup size={18} />} className="soup-lobby ent-page" actions={
    <Link className="btn btn-ghost btn-sm" to="/entertainment" {...preloadIntentProps('/entertainment')}><ArrowLeft size={16} aria-hidden="true" /><span className="btn-text">{t('location.entertainment')}</span></Link>
  }>
    <p className="muted single-lobby-subtitle">{t('soup.description')}</p>
    <div className="single-difficulty-grid">{AVAILABLE_DIFFICULTIES.map((difficulty) => {
      const Icon = difficultyIcon(difficulty.key);
      return <button key={difficulty.key} className={`single-difficulty-option${selected === difficulty.key ? ' active' : ''}`}
        aria-pressed={selected === difficulty.key} style={{ ['--diff-color' as string]: difficultyColor(difficulty.key) }} onClick={() => {
          setSelected(difficulty.key);
          try { localStorage.setItem(KEY, difficulty.key); } catch { /* Storage is optional. */ }
        }}>
        <span className="single-difficulty-icon"><Icon size={20} /></span>
        <span className="single-difficulty-copy"><strong>{difficultyLabel(t, difficulty.key)}</strong><small>{difficultyDescription(t, difficulty.key)}</small></span>
        <span className="single-difficulty-check">{selected === difficulty.key && <Check size={17} />}</span>
      </button>;
    })}</div>
    <div className="single-lobby-action"><button className="btn btn-lg btn-green" onClick={() => navigate(`/turtle-soup/${selected}`)} {...preloadIntentProps('turtleSoupGame')}><Play size={17} />{t('singleLobby.start')}</button></div>
    <div className="soup-rules-entry"><GameRules variant="turtle-soup" /></div>
  </Page>;
}
