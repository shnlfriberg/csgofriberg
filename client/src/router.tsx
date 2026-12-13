import { lazy, Suspense, useEffect } from 'react';
import { createBrowserRouter, Navigate, Outlet, useLocation } from 'react-router-dom';
import { getNextLevelRoutes, loadRouteModule, scheduleRoutePreload } from './routePreload';

const TimelineSort = lazy(() => loadRouteModule('timelineSort'));
const ChainPage = lazy(() => loadRouteModule('csChain'));
const GridPage = lazy(() => loadRouteModule('grid'));
const CardLink = lazy(() => loadRouteModule('cardLink'));
const TurtleSoupLobby = lazy(() => loadRouteModule('turtleSoupLobby'));
// Entertainment pages load on demand, so the 图寻 styles stay out of the main bundle.
const Entertainment = lazy(() => loadRouteModule('entertainment'));
const LocationMenu = lazy(() => loadRouteModule('locationMenu'));
const LocationGame = lazy(() => loadRouteModule('locationGame'));
const LocationMulti = lazy(() => loadRouteModule('locationMulti'));
const LocationHistory = lazy(() => loadRouteModule('locationHistory'));
const LocationSubmission = lazy(() => loadRouteModule('locationSubmission'));
const TurtleSoupGame = lazy(() => loadRouteModule('turtleSoupGame'));
import { useAuth } from './store/auth';
import Home from './pages/Home';
const Login = lazy(() => loadRouteModule('login'));
const EmailVerify = lazy(() => loadRouteModule('emailVerify'));
const PasswordReset = lazy(() => loadRouteModule('passwordReset'));
const Search = lazy(() => loadRouteModule('search'));
const SingleGame = lazy(() => loadRouteModule('singleGame'));
const SingleLobby = lazy(() => loadRouteModule('singleLobby'));
const MultiLobby = lazy(() => loadRouteModule('multiLobby'));
const MultiRoom = lazy(() => loadRouteModule('multiRoom'));
const Stats = lazy(() => loadRouteModule('stats'));
const Leaderboard = lazy(() => loadRouteModule('leaderboard'));
const Announcements = lazy(() => loadRouteModule('announcements'));
const DailyLobby = lazy(() => loadRouteModule('dailyLobby'));
const DailyChallenge = lazy(() => loadRouteModule('dailyChallenge'));
const Admin = lazy(() => loadRouteModule('admin'));
const NotFound = lazy(() => loadRouteModule('notFound'));
import RouteError from './components/RouteError';
import Page from './components/Page';
import { Wrench } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/* 所有游戏与数据页面均不强制登录,仅管理后台需要管理员身份 */
function RequireAdmin() {
  const { t } = useTranslation();
  const { user, initialized } = useAuth();
  if (!initialized) {
    return (
      <Page title={t('admin.title')} icon={<Wrench size={17} />}>
        <div className="page-loading" aria-label={t('home.restoring')}>
          <div className="spinner" />
        </div>
      </Page>
    );
  }
  return user?.role === 'admin' ? <Outlet /> : <Navigate to="/" replace />;
}

export function RoutePreloader() {
  const { pathname } = useLocation();
  useEffect(() => scheduleRoutePreload(getNextLevelRoutes(pathname)), [pathname]);
  return null;
}

export const router = createBrowserRouter([
  {
    errorElement: <RouteError />,
    element: (
      <>
        <RoutePreloader />
        <Suspense fallback={<div className="page-loading" role="status"><div className="spinner" /></div>}>
          <Outlet />
        </Suspense>
      </>
    ),
    children: [
      { path: '/', element: <Home /> },
      { path: '/login', element: <Login /> },
      { path: '/email-verify', element: <EmailVerify /> },
      { path: '/password-reset', element: <PasswordReset /> },
      { path: '/search', element: <Search /> },
      { path: '/single', element: <SingleLobby /> },
      { path: '/entertainment', element: <Entertainment /> },
      { path: '/entertainment/location', element: <LocationMenu /> },
      { path: '/entertainment/timeline-sort', element: <TimelineSort /> },
      { path: '/entertainment/cs-chain/:scene?', element: <ChainPage /> },
      { path: '/entertainment/grid/:scene?', element: <GridPage /> },
      { path: '/entertainment/card-link', element: <CardLink /> },
      // The page pauses uploads when unavailable, without discarding its local queue.
      { path: '/entertainment/location/submit', element: <LocationSubmission /> },
      { path: '/entertainment/location/random', element: <LocationGame mode="random" /> },
      { path: '/entertainment/location/daily', element: <LocationGame mode="daily" /> },
      { path: '/entertainment/location/multi', element: <LocationMulti /> },
      { path: '/entertainment/location/history', element: <LocationHistory /> },
      { path: '/turtle-soup', element: <TurtleSoupLobby /> },
      { path: '/turtle-soup/:mode', element: <TurtleSoupGame /> },
      { path: '/single/:mode', element: <SingleGame /> },
      { path: '/daily', element: <DailyLobby /> },
      { path: '/daily/:mode', element: <DailyChallenge /> },
      { path: '/multi', element: <MultiLobby /> },
      { path: '/multi/room', element: <MultiRoom /> },
      { path: '/stats', element: <Stats /> },
      { path: '/leaderboard', element: <Leaderboard /> },
      { path: '/announcement', element: <Announcements /> },
      {
        element: <RequireAdmin />,
        children: [{ path: '/admin/*', element: <Admin /> }],
      },
      { path: '*', element: <NotFound /> },
    ],
  },
]);
