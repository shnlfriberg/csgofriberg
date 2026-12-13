import '../styles/data-admin.css';
import { useSearchParams } from 'react-router-dom';
import { lazy, Suspense, useEffect, useRef, useState, type ComponentType, type LazyExoticComponent } from 'react';
import { Trophy } from 'lucide-react';
import Page from '../components/Page';
import DataTable, { Column } from '../components/DataTable';
import { api, errMsg } from '../api/client';
import { useAuth } from '../store/auth';
import { useTranslation } from 'react-i18next';
import { AVAILABLE_DIFFICULTIES } from '../config/difficulties';
import { difficultyLabel } from '../utils/difficulty';
import { getLeaderboardTabs, type LeaderboardMode } from '../modes/registry';

const lazyLeaderboardViews = new Map<LeaderboardMode, LazyExoticComponent<ComponentType>>();
for (const tab of getLeaderboardTabs()) {
  if (tab.loadComponent) {
    lazyLeaderboardViews.set(tab.mode, lazy(tab.loadComponent));
  }
}

interface BoardRow {
  id: number;
  displayId: string;
  total: number;
  wins: number;
  winRate: number;
  avgGuesses: number | null;
}

interface LeaderboardResponse {
  mode: LeaderboardMode;
  difficulty: string;
  items: BoardRow[];
  currentUser: { displayId: string; rank: number | null } | null;
}

export default function Leaderboard() {
  const { t } = useTranslation();
  const difficulties = AVAILABLE_DIFFICULTIES;
  const tabs = getLeaderboardTabs();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = tabs.find((tab) => tab.mode === searchParams.get('mode')) ?? tabs[0];
  const mode: LeaderboardMode = activeTab.mode;
  const CustomBoard = lazyLeaderboardViews.get(mode);
  const hasCustomBoard = Boolean(CustomBoard);
  const [difficulty, setDifficulty] = useState(AVAILABLE_DIFFICULTIES[0]?.key ?? 'beginner');
  const [rows, setRows] = useState<BoardRow[]>([]);
  const [currentUser, setCurrentUser] = useState<LeaderboardResponse['currentUser']>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const requestId = useRef(0);
  const currentUserId = useAuth((state) => state.user?.id ?? null);

  useEffect(() => {
    if (difficulties.length && !difficulties.some((item) => item.key === difficulty)) {
      setDifficulty(difficulties[0].key);
    }
  }, [difficulties, difficulty]);

  useEffect(() => {
    const currentRequest = ++requestId.current;
    setLoading(true);
    setError(null);
    setRows([]);
    setCurrentUser(null);
    if (hasCustomBoard) { setLoading(false); return; }
    api
      .get<LeaderboardResponse>('/leaderboard', { params: { mode, difficulty } })
      .then((res) => {
        if (currentRequest !== requestId.current) return;
        setRows(res.data.items);
        setCurrentUser(res.data.currentUser);
      })
      .catch((err) => {
        if (currentRequest === requestId.current) setError(errMsg(err));
      })
      .finally(() => {
        if (currentRequest === requestId.current) setLoading(false);
      });
  }, [mode, hasCustomBoard, difficulty, currentUserId, retry]);

  const resetBoard = () => {
    setLoading(true);
    setRows([]);
    setCurrentUser(null);
  };

  const chooseMode = (next: LeaderboardMode) => {
    if (next === mode) return;
    requestId.current++;
    setSearchParams({ mode: next });
    resetBoard();
  };

  const chooseDifficulty = (next: string) => {
    if (next === difficulty) return;
    setDifficulty(next);
    resetBoard();
  };

  const columns: Column<BoardRow>[] = [
    { key: 'rank', title: '#', render: (_r, index) => index + 1 },
    {
      key: 'displayId',
      title: t('leaderboard.player'),
      render: (row) => (
        <span className="leaderboard-player-label">
          {row.displayId}
          {row.id === currentUserId && <span className="leaderboard-self-marker">{t('leaderboard.self')}</span>}
        </span>
      ),
    },
    { key: 'wins', title: t('leaderboard.wins') },
    { key: 'total', title: t('leaderboard.total') },
    { key: 'winRate', title: t('leaderboard.winRate'), render: (r) => `${(r.winRate * 100).toFixed(1)}%` },
    ...(mode === 'multi' ? [] : [{
      key: 'avgGuesses',
      title: t(mode === 'turtle-soup' ? 'soup.avgQuestions' : 'leaderboard.avgGuesses'),
      render: (r: BoardRow) => (r.avgGuesses != null ? r.avgGuesses.toFixed(2) : '-'),
    }]),
  ];

  const selectionLabel = t('leaderboard.selection', {
    mode: t(activeTab.labelKey),
    difficulty: difficultyLabel(t, difficulty),
  });

  return (
    <Page title={t('leaderboard.title')} icon={<Trophy size={17} />}>
      {!hasCustomBoard && currentUserId != null && (
        <div
          className="leaderboard-self-summary"
          aria-label={t('leaderboard.myRank')}
          aria-busy={loading}
        >
          <span className="leaderboard-self-summary-label">{t('leaderboard.myRank')}</span>
          <strong>
            {loading
              ? <span className="leaderboard-self-placeholder rank" aria-hidden="true" />
              : currentUser?.rank == null ? t('leaderboard.unranked') : `#${currentUser.rank}`}
          </strong>
          <span className="leaderboard-self-summary-name">
            {loading
              ? <span className="leaderboard-self-placeholder name" aria-hidden="true" />
              : currentUser?.displayId ?? '\u00a0'}
          </span>
        </div>
      )}
      <div className="leaderboard-controls">
        {error && <div role="alert"><p>{error}</p><button className="btn" disabled={loading} onClick={() => setRetry((value) => value + 1)}>{t('common.retry')}</button></div>}
        <div className="leaderboard-mode-tabs" role="tablist" aria-label={t('leaderboard.modeLabel')}>
          {tabs.map((option, index) => (
            <button
              type="button"
              role="tab"
              aria-selected={mode === option.mode}
              tabIndex={mode === option.mode ? 0 : -1}
              className={mode === option.mode ? 'active' : ''}
              key={option.mode}
              onClick={() => chooseMode(option.mode)}
              onKeyDown={(event) => {
                let nextIndex: number | null = null;
                if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
                else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
                else if (event.key === 'Home') nextIndex = 0;
                else if (event.key === 'End') nextIndex = tabs.length - 1;
                if (nextIndex === null) return;
                event.preventDefault();
                chooseMode(tabs[nextIndex].mode);
                event.currentTarget.parentElement
                  ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIndex]
                  ?.focus();
              }}
            >
              {t(option.labelKey)}
            </button>
          ))}
        </div>
        {!hasCustomBoard && <label className="leaderboard-difficulty-select">
          <span>{t('leaderboard.difficultyLabel')}</span>
          <select
            className="input"
            value={difficulty}
            onChange={(event) => chooseDifficulty(event.target.value)}
          >
            {difficulties.map((option) => (
              <option key={option.key} value={option.key}>
                {difficultyLabel(t, option.key)}
              </option>
            ))}
          </select>
        </label>}
      </div>
      {CustomBoard ? (
        <Suspense fallback={<div className="page-loading" role="status"><div className="spinner" /></div>}>
          <CustomBoard />
        </Suspense>
      ) : (
        <div className={`card leaderboard-card leaderboard-card-${mode}`}>
          <DataTable
            columns={columns}
            rows={rows}
            rowKey={(r) => r.id}
            loading={loading}
            empty={t('leaderboard.empty', { type: selectionLabel })}
          />
        </div>
      )}
    </Page>
  );
}
