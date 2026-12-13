/// <reference types="vitest/config" />
import { defineConfig, loadEnv, type Connect } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const { getBuildInfo } = createRequire(import.meta.url)('../scripts/build-info.cjs');

const localEnv = loadEnv('development', fileURLToPath(new URL('../', import.meta.url)), 'VITE_');
const apiTarget = process.env.VITE_API_PROXY_TARGET || localEnv.VITE_API_PROXY_TARGET || 'http://localhost:3000';
const devPort = Number(process.env.VITE_DEV_PORT || localEnv.VITE_DEV_PORT || 5173);

const configuredVersion = process.env.RESOURCE_VERSION?.trim();
if (configuredVersion && !/^\d{13}$/.test(configuredVersion)) {
  throw new Error('RESOURCE_VERSION must be a 13-digit Unix timestamp in milliseconds');
}
const resourceVersion = configuredVersion || String(Date.now());
process.env.VITE_RESOURCE_VERSION = resourceVersion;

/**
 * Strict, explicit allowlist of modules allowed inside the initial `/` boot shell (`app-core`).
 * NO catch-all fallback is allowed to land in `app-core`.
 */
const APP_CORE_MODULES = new Set([
  'buildInfo.ts',
  'resourceVersion.ts',
  'router.tsx',
  'routePreload.ts',
  'modes/registry.ts',
  'modes/manifest.ts',
  'pages/Home.tsx',
  'api/authSession.ts',
  'api/client.ts',
  'api/pow.ts',
  'api/powJs.ts',
  'api/runtimeConfig.ts',
  'api/session.ts',
  'store/auth.ts',
  'store/dailyDifficulty.ts',
  'store/guest.ts',
  'store/motion.ts',
  'store/singleDifficulty.ts',
  'store/theme.ts',
  'config/difficulties.ts',
  'card-link/errors.ts',
  'i18n/index.ts',
  'i18n/lazyBundles.ts',
  'i18n/messages.ts',
  'i18n/presence.ts',
  'i18n/recovery.ts',
  'i18n/resources.ts',
  'i18n/roomKernel.ts',
  'hooks/useCountdown.ts',
  'hooks/useModalA11y.ts',
  'utils/chunkRecovery.ts',
  'utils/difficulty.ts',
  'utils/requestId.ts',
  'utils/scrollLock.ts',
  'utils/sessionStorage.ts',
  'components/AnnouncementDialog.tsx',
  'card-link/components/CardLinkIcon.tsx',
  'components/ConfirmDialog.tsx',
  'components/DuckIcon.tsx',
  'components/GameRules.tsx',
  'components/HomeFriendLinks.tsx',
  'components/HomeSpecialThanks.tsx',
  'components/LanguageSelect.tsx',
  'components/MenuCard.tsx',
  'components/ModalPortal.tsx',
  'components/Page.tsx',
  'components/PersonalSettings.tsx',
  'components/ResourceUpdateDialog.tsx',
  'components/RootErrorBoundary.tsx',
  'components/RouteError.tsx',
  'components/ThemeToggle.tsx',
  'components/Toast.tsx',
  'components/VersionFooter.tsx',
]);

const FEATURE_HUBS_MODULES = new Set([
  'pages/Login.tsx',
  'pages/EmailVerify.tsx',
  'pages/PasswordReset.tsx',
  'pages/SingleLobby.tsx',
  'pages/DailyLobby.tsx',
  'pages/Announcements.tsx',
  'pages/Entertainment.tsx',
  'pages/NotFound.tsx',
  'components/GameRulesDialog.tsx',
  'components/PersonalSettingsDialog.tsx',
  'components/HomeSpecialThanksDialog.tsx',
  'components/HomeFriendLinksDialog.tsx',
  'api/geetest.ts',
  'config/friendLinks.ts',
  'config/specialThanks.ts',
  'utils/password.ts',
]);

const FEATURE_REALTIME_MODULES = new Set([
  'api/socket.ts',
  'api/roomKernel.ts',
  'hooks/useRoomSession.ts',
  'hooks/useMatchmakingQueue.ts',
  'hooks/useDailyPresence.ts',
  'hooks/useCardMotion.ts',
  'hooks/usePointerCardDrag.ts',
  'components/RoomCodeShare.tsx',
  'components/OccupiedRoomDialog.tsx',
  'components/OptionGroup.tsx',
  'components/RematchVote.tsx',
]);

const FEATURE_STATS_MODULES = new Set([
  'pages/Stats.tsx',
  'pages/Leaderboard.tsx',
  'pages/Search.tsx',
  'components/Badge.tsx',
  'components/DataTable.tsx',
  'components/StatsModeTabs.tsx',
  'components/StatsOverview.tsx',
  'components/StatsHistory.tsx',
  'components/ReplayDialog.tsx',
  'components/PlayerStatsDialog.tsx',
  'components/PlayerStatsSummary.tsx',
  'components/useCareerStats.ts',
  'components/GuessBoard.tsx',
  'components/GuessInputBar.tsx',
  'components/PlayerCombobox.tsx',
  'components/AnswerOverlay.tsx',
  'turtle-soup/components/SoupLog.tsx',
  'api/playerList.ts',
  'api/useGamePlayerList.ts',
  'turtle-soup/turtleSoup.ts',
  'utils/playerGeography.ts',
  'utils/playerRoles.ts',
  'utils/playerTeam.ts',
  'timeline-sort/types.ts',
  'timeline-sort/SummaryList.tsx',
  'timeline-sort/PlayerEvents.tsx',
  'cs-chain/types.ts',
  'cs-chain/CareerSummary.tsx',
  'grid/CareerSummary.tsx',
]);

function rejectFavicon({ middlewares }: { middlewares: Connect.Server }) {
  middlewares.use((req, res, next) => {
    if (req.url?.split('?')[0] !== '/favicon.svg') return next();
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not Found');
  });
}

export default defineConfig({
  define: { __BUILD_INFO__: JSON.stringify(getBuildInfo()) },
  plugins: [
    react(),
    {
      name: 'no-favicon',
      configureServer: rejectFavicon,
      configurePreviewServer: rejectFavicon,
    },
    {
      // 把 Vite 注入 head 的 CSS(如 *.module.css 的产物)搬进 body 的样式表组,
      // 保证首绘只依赖 head 内联启动屏样式,不被任何外链 CSS 阻塞
      name: 'move-injected-css-to-body',
      apply: 'build',
      transformIndexHtml: {
        order: 'post',
        handler(html: string) {
          const moved: string[] = [];
          const stripped = html.replace(
            /[ \t]*<link rel="stylesheet" crossorigin[^>]*>\r?\n?/g,
            (match) => {
              moved.push(match.trim());
              return '';
            }
          );
          if (!moved.length) return html;
          return stripped.replace(
            /<link rel="stylesheet"(?![^>]*crossorigin)[^>]*data-(?:light|blast)-theme[^>]*>/,
            (firstThemeLink) => `${moved.join('\n    ')}\n    ${firstThemeLink}`
          );
        },
      },
    },
  ],
  server: {
    port: devPort,
    proxy: {
      '/api': apiTarget,
      '/location-assets': apiTarget,
      '/socket.io': { target: apiTarget, ws: true },
    },
  },
  build: {
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        // Strict, acyclic, non-fallback chunk DAG:
        //   vendor / i18n / realtime (third-party long-term cache)
        //     <- app-core (strict explicit `/` boot-shell allowlist ONLY)
        //       <- feature-hubs (lazy non-game pages & Home modal bodies)
        //       <- feature-stats (shared stats/leaderboard/search/replay/guess UI)
        //       <- feature-realtime (shared socket & room kernel runtime -> realtime)
        //         <- mode-* (7 cohesive, mutually-isolated game mode bundles)
        //           <- admin (leaf admin console)
        // 注意:所有依赖 React 的包必须同在 vendor 内,避免 chunk 间循环引用。
        manualChunks(id: string) {
          const norm = id.replace(/\\/g, '/');
          // Shared multi-chunk CSS files are pinned to a shared layer so Rollup never
          // hoists them into an arbitrary mode chunk and creates cross-mode edges.
          if (norm.endsWith('.css')) {
            if (norm.endsWith('/client/src/styles/data-admin.css')) return 'feature-stats';
            if (norm.endsWith('/client/src/styles/daily.css')) return 'style-daily';
            if (norm.endsWith('/client/src/styles/entertainment.css')) return 'style-entertainment';
            return undefined;
          }

          // 1. Third-party vendor & runtime chunks (immutable long-term cache)
          if (norm.includes('/node_modules/')) {
            if (/socket\.io|engine\.io/.test(norm)) return 'realtime';
            if (/\/node_modules\/i18next\//.test(norm)) return 'i18n';
            return 'vendor';
          }

          // 2. Shared cross-package workspaces
          if (/\/packages\/shared-core\//.test(norm)) return 'app-core';
          const game = norm.match(/\/games\/([\w-]+)\/(client|core)\/(.+)$/);
          if (game) {
            const [, mode, side, file] = game;
            const key = `${mode}/${file}`;
            if (side === 'core') return `mode-${mode}`;
            if (file === 'manifest.ts' || APP_CORE_MODULES.has(key)) return 'app-core';
            if (FEATURE_STATS_MODULES.has(key)) return 'feature-stats';
            if (file.startsWith('admin/')) return 'admin';
            return `mode-${mode}`;
          }

          const srcMarker = '/client/src/';
          const srcIndex = norm.indexOf(srcMarker);
          if (srcIndex === -1) return undefined;
          const rel = norm.slice(srcIndex + srcMarker.length);

          // Entry & worker files stay in their own Vite entry/worker chunks
          if (rel === 'main.tsx' || rel.endsWith('.worker.ts')) return undefined;

          // 3. Explicit shared foundation layers (strict allowlists — NO fallback!)
          if (APP_CORE_MODULES.has(rel)) return 'app-core';
          if (FEATURE_HUBS_MODULES.has(rel)) return 'feature-hubs';
          if (FEATURE_REALTIME_MODULES.has(rel)) return 'feature-realtime';
          if (FEATURE_STATS_MODULES.has(rel)) return 'feature-stats';

          if (
            rel === 'pages/Admin.tsx' ||
            rel.startsWith('components/admin/') ||
            rel === 'i18n/adminUi.ts' ||
            rel === 'i18n/admin.ts'
          ) {
            return 'admin';
          }
          if (
            rel === 'pages/SingleGame.tsx' ||
            rel === 'pages/DailyChallenge.tsx' ||
            rel === 'pages/MultiLobby.tsx' ||
            rel === 'pages/MultiRoom.tsx' ||
            rel === 'store/multiLobbyPreferences.ts' ||
            rel.startsWith('multi/')
          ) {
            return 'mode-classic';
          }

          // Never silently fall back into app-core!
          return undefined;
        },
      },
    },
    // CSP style-src is 'self' (+ unsafe-inline); data: stylesheet URLs are blocked.
    assetsInlineLimit(filePath, content) {
      if (/\.(?:avif|gif|jpe?g|png|svg|webp)$/i.test(filePath) || filePath.endsWith('.css')) {
        return false;
      }
      return content.length < 4096;
    },
  },
  test: {
    dir: '..',
    include: ['client/{src,test}/**/*.{test,spec}.{ts,tsx}', 'games/*/tests/client/**/*.{test,spec}.{ts,tsx}'],
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    css: false,
    restoreMocks: true,
    clearMocks: true,
  },
});
