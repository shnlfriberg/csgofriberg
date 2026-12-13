/// <reference types="vitest/config" />
import { defineConfig, loadEnv } from 'vite';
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

export default defineConfig({
  define: { __BUILD_INFO__: JSON.stringify(getBuildInfo()) },
  plugins: [
    react(),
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
            /<link rel="stylesheet"(?![^>]*crossorigin)[^>]*data-blast-theme[^>]*>/,
            (firstBlastLink) => `${moved.join('\n    ')}\n    ${firstBlastLink}`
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
        // 重型路由按需加载；共享依赖保留稳定分组用于长缓存：
        // 业务代码变更时 vendor chunk 的 hash 不变,老用户无需重新下载。
        // 注意:所有依赖 React 的包必须同在 vendor 内,单独拆出的 chunk
        // 只能是确定不依赖 React 的包,否则 chunk 间会形成循环引用,
        // 运行时报 "Cannot read properties of undefined (reading 'createContext')"
        manualChunks(id: string) {
          const norm = id.replace(/\\/g, '/');
          // Let Vite handle CSS extraction per chunk naturally so CSS never forces cross-chunk JS edges.
          if (norm.endsWith('.css')) return undefined;

          // 1. Third-party vendor & runtime chunks (immutable long-term cache)
          if (norm.includes('/node_modules/')) {
            if (/socket\.io|engine\.io/.test(norm)) return 'realtime';
            if (/\/node_modules\/i18next\//.test(norm)) return 'i18n';
            return 'vendor';
          }

          // 2. Shared location submission helpers used by both LocationSubmission and Admin -> live in mode-location
          // so mode-location NEVER depends on admin.
          if (
            /\/client\/src\/components\/admin\/location\/(?:api\.ts|CaptureImagePreview\.tsx)$/.test(norm)
          ) {
            return 'mode-location';
          }

          // 3. Phase 3: Admin console (leaf chunk, loaded only by administrators)
          if (
            /\/client\/src\/pages\/Admin\.tsx$/.test(norm) ||
            /\/client\/src\/components\/admin\//.test(norm) ||
            /\/client\/src\/i18n\/adminUi\.ts$/.test(norm) ||
            /\/client\/src\/card-link\/Admin/.test(norm) ||
            /\/client\/src\/cs-chain\/Admin/.test(norm) ||
            /\/client\/src\/grid\/(?:Admin|Database)/.test(norm) ||
            /\/client\/src\/timeline-sort\/(?:Admin|EventManager|FactCatalogAdmin|FactPlaytest|NewsLibraryAdmin|MediaImport)/.test(norm)
          ) {
            return 'admin';
          }

          // 4. Phase 2B: Per-game-mode bundles (1 cohesive JS chunk per mode: pages + board + stats + rules + i18n + core)
          if (
            /\/packages\/location-core\//.test(norm) ||
            /\/client\/src\/location\//.test(norm) ||
            /\/client\/src\/pages\/Location/.test(norm) ||
            /\/client\/src\/i18n\/location\.ts$/.test(norm)
          ) {
            return 'mode-location';
          }
          if (
            /\/packages\/card-link-core\//.test(norm) ||
            (/\/client\/src\/card-link\//.test(norm) && !/\/client\/src\/card-link\/errors\.ts$/.test(norm)) ||
            /\/client\/src\/pages\/CardLink\.tsx$/.test(norm) ||
            /\/client\/src\/components\/CardLinkRules\.tsx$/.test(norm)
          ) {
            return 'mode-card-link';
          }
          if (
            (/\/client\/src\/timeline-sort\//.test(norm) &&
              !/\/client\/src\/timeline-sort\/(?:types|SummaryList|PlayerEvents)\.tsx?$/.test(norm)) ||
            /\/client\/src\/pages\/TimelineSort\.tsx$/.test(norm) ||
            /\/client\/src\/components\/TimelineReplay\.tsx$/.test(norm)
          ) {
            return 'mode-timeline-sort';
          }
          if (
            /\/client\/src\/cs-chain\//.test(norm) &&
            !/\/client\/src\/cs-chain\/CareerSummary\.tsx$/.test(norm)
          ) {
            return 'mode-cs-chain';
          }
          if (
            /\/client\/src\/grid\//.test(norm) &&
            !/\/client\/src\/grid\/CareerSummary\.tsx$/.test(norm)
          ) {
            return 'mode-grid';
          }
          if (
            /\/client\/src\/pages\/TurtleSoup(?:Lobby|Game)\.tsx$/.test(norm) ||
            /\/client\/src\/i18n\/turtleSoup\.ts$/.test(norm)
          ) {
            return 'mode-turtle-soup';
          }
          if (
            /\/client\/src\/pages\/(?:SingleGame|DailyChallenge|MultiRoom)\.tsx$/.test(norm)
          ) {
            return 'mode-classic';
          }

          // 5. Phase 2A: Secondary hubs & replay/stats primitives (Stats, Leaderboard, Search)
          if (
            /\/client\/src\/pages\/(?:Stats|Leaderboard|Search)\.tsx$/.test(norm) ||
            /\/client\/src\/components\/(?:StatsModeTabs|StatsOverview|StatsHistory|ReplayDialog|PlayerStatsDialog|PlayerStatsSummary|GuessBoard|GuessInputBar|AnswerOverlay|SoupLog)\.tsx$/.test(norm) ||
            /\/client\/src\/hooks\/useCareerStats\.ts$/.test(norm) ||
            /\/client\/src\/timeline-sort\/(?:SummaryList|PlayerEvents)\.tsx$/.test(norm) ||
            /\/client\/src\/(?:cs-chain|grid)\/CareerSummary\.tsx$/.test(norm)
          ) {
            return 'feature-stats';
          }

          // 6. Phase 1: Shared app foundation & boot shell (strict DAG root — never depends on modes/stats/admin)
          if (
            /\/packages\/shared-core\//.test(norm) ||
            (/\/client\/src\//.test(norm) && !/\/client\/src\/main\.tsx$/.test(norm))
          ) {
            return 'app-core';
          }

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
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    css: false,
    restoreMocks: true,
    clearMocks: true,
  },
});
