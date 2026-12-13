import { setupChainSocket } from './cs-chain/socket';
import { chainAdmin } from './cs-chain/routes';
import { setupTimelineSocket } from './timeline-sort/socket';
import { gridRoutes, gridAdmin, gridMedia } from './grid/routes';
import { timelineAdmin, timelineMedia, timelineRoutes } from './timeline-sort/routes';
import { catalogImportBytes } from './timeline-sort/rules';
import { timelineNewsAdmin } from './timeline-news/routes';
import cardRoutes, { adminCardRoutes } from './card-link/routes';
import { setupCardSocket } from './card-link/socket';
import express from 'express';
import http from 'http';
import cors from 'cors';
import helmet from 'helmet';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { Server } from 'socket.io';
import { socketAdapterOptions, socketServerOptions } from './socket/options';
import { recordHttpTraffic, recordSocketTraffic } from './services/trafficMetrics';
import { createAdapter } from '@socket.io/redis-adapter';
import { config, validateProductionConfig } from './config';
import { assertDatabaseReady } from './db/ready';
import { db } from './db/knex';
import { errorHandler } from './middleware/common';
import authRoutes from './routes/auth';
import playerRoutes, { playerPhotos } from './routes/players';
import gameRoutes from './routes/game';
import statsRoutes from './routes/stats';
import leaderboardRoutes from './routes/leaderboard';
import announcementRoutes from './routes/announcements';
import adminRoutes from './routes/admin';
import externalPlayerRoutes, { externalPlayerAuth } from './routes/externalPlayers';
import { setupSocket } from './socket';
import {
  closeRedis,
  duplicateRedisClient,
  initRedis,
  isRedisTimeoutError,
} from './redis';
import { initPlayerCache } from './services/playerCache';
import { rateLimit } from './middleware/rateLimit';
import { initMatchResultWorker } from './services/matchResultQueue';
import powRoutes from './routes/pow';
import { requirePow } from './middleware/pow';
import { closePasswordWorkers } from './services/password';
import { startRuntimeMonitor } from './services/runtimeMonitor';
import { requireAdmin, requireAuth } from './middleware/auth';
import { parseJsonOnce, rejectOversizedBody } from './middleware/jsonBody';
import { rejectMissingClientAsset, setClientAssetCacheHeaders } from './middleware/clientAssets';
import { injectUmamiScript } from './services/umami';
import runtimeConfigRoutes from './routes/runtimeConfig';
import healthRoutes from './routes/health';
import dailyChallengeRoutes from './routes/dailyChallenge';
import locationRoutes, { adminLocationRoutes } from './location/routes';
import { assetDirectory } from './location/assets';
import { setupLocationSocket } from './location/rooms';
import { expireGridPractice, prepareDaily as prepareGridDaily } from './grid/games';
import { startLeasedWorker } from './rooms/kernel/lease';
import { startDailyScheduler } from './services/dailyScheduler';
import { expireLegacyCacheGenerations } from './services/queryCache';
import { startLocationDailyScheduler } from './location/dailyScheduler';
import locationSubmissionRoutes from './location/submissionRoutes';
import { publicSubmissionAssetGuard } from './location/submissionAssetGuard';
import { requireAllowedBrowserOrigin } from './middleware/browserOrigin';
import { closeRejectedBody } from './middleware/rejectUnreadBody';

const SHUTDOWN_TIMEOUT_MS = 10_000;
const CLOUDFLARE_INSIGHTS_SCRIPT_ORIGIN = 'https://static.cloudflareinsights.com';
const CLOUDFLARE_INSIGHTS_BEACON_ORIGIN = 'https://cloudflareinsights.com';
const GEETEST_SCRIPT_ORIGIN = 'https://static.geetest.com';
const GEETEST_API_ORIGIN = 'https://gcaptcha4.geetest.com';
const GEETEST_FALLBACK_API_ORIGIN = 'https://api.geetest.com';
const GEETEST_GEEVISIT_ORIGIN = 'https://gcaptcha4.geevisit.com';
const GEETEST_GSENSEBOT_ORIGIN = 'https://gcaptcha4.gsensebot.com';

process.on('unhandledRejection', (reason) => {
  if (isRedisTimeoutError(reason)) {
    console.error('[server:redis-timeout-unhandled]', reason);
    return;
  }
  console.error('[server:unhandled-rejection]', reason);
  setImmediate(() => {
    throw reason instanceof Error ? reason : new Error(String(reason));
  });
});

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        onTimeout();
        reject(new Error('SHUTDOWN_TIMEOUT'));
      } catch (err) {
        reject(err);
      }
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function main() {
  validateProductionConfig();
  const stopRuntimeMonitor = startRuntimeMonitor();
  console.log('[server] 正在验证数据库结构');
  await assertDatabaseReady();
  console.log('[server] 数据库结构验证通过');
  const redisReady = await initRedis();
  await initPlayerCache();
  const stopMatchWorker = redisReady ? await initMatchResultWorker() : async () => undefined;

  const app = express();
  app.use(closeRejectedBody);
  app.use(recordHttpTraffic);
  app.set('trust proxy', config.trustProxy ? 1 : false);

  // index.html 含内联脚本(主题开关、启动屏进度),CSP 不放开 unsafe-inline,
  // 而是从实际服务的 HTML 计算各内联脚本的 sha256 哈希加入 script-src
  const clientDist = path.resolve(__dirname, '../../client/dist');
  const clientIndexPath = path.join(clientDist, 'index.html');
  const rawIndexHtml = fs.existsSync(clientIndexPath)
    ? fs.readFileSync(clientIndexPath, 'utf8')
    : null;
  const inlineScriptHashes = rawIndexHtml
    ? [...rawIndexHtml.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(
        (match) => `'sha256-${crypto.createHash('sha256').update(match[1], 'utf8').digest('base64')}'`
      )
    : [];

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: [
          "'self'",
          "'wasm-unsafe-eval'",
          CLOUDFLARE_INSIGHTS_SCRIPT_ORIGIN,
          GEETEST_SCRIPT_ORIGIN,
          GEETEST_API_ORIGIN,
          GEETEST_GEEVISIT_ORIGIN,
          GEETEST_GSENSEBOT_ORIGIN,
          ...(config.umami ? [config.umami.origin] : []),
          ...inlineScriptHashes,
        ],
        workerSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", GEETEST_SCRIPT_ORIGIN],
        imgSrc: [
          "'self'",
          'data:',
          GEETEST_SCRIPT_ORIGIN,
          GEETEST_API_ORIGIN,
          GEETEST_GEEVISIT_ORIGIN,
          GEETEST_GSENSEBOT_ORIGIN,
        ],
        fontSrc: ["'self'", 'data:', GEETEST_SCRIPT_ORIGIN],
        connectSrc: [
          "'self'",
          ...config.corsOrigins,
          CLOUDFLARE_INSIGHTS_BEACON_ORIGIN,
          GEETEST_API_ORIGIN,
          GEETEST_FALLBACK_API_ORIGIN,
          GEETEST_GEEVISIT_ORIGIN,
          GEETEST_GSENSEBOT_ORIGIN,
          ...(config.umami ? [config.umami.origin] : []),
        ],
        objectSrc: ["'none'"],
        frameSrc: [
          "'self'",
          'https://*.geetest.com',
          GEETEST_GEEVISIT_ORIGIN,
          GEETEST_GSENSEBOT_ORIGIN,
        ],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
  }));
  app.use(cors({ origin: config.corsOrigins, credentials: true }));
  app.use((req, res, next) => {
    if (shuttingDown) return res.status(503).json({ code: 'SERVER_SHUTTING_DOWN' });
    next();
  });
  app.use(requireAllowedBrowserOrigin);
  app.use('/api/health', healthRoutes);
  app.use('/api', rateLimit({ name: 'api', limit: 600, windowSeconds: 60 }));
  app.use('/api/pow', rejectOversizedBody(16 * 1024), parseJsonOnce('16kb'));
  app.use('/api/pow', powRoutes);
  // Public runtime configuration is deliberately mounted before the PoW gate.
  // It contains only non-secret browser configuration such as the GeeTest ID.
  app.use('/api/runtime-config', runtimeConfigRoutes);
  app.use('/api/external', externalPlayerAuth);
  app.use(
    '/api/external',
    rejectOversizedBody(config.adminImportBodyLimitBytes),
    parseJsonOnce(`${config.adminImportBodyLimitBytes}b`)
  );
  app.use('/api/external', externalPlayerRoutes);
  app.use('/api/grid/media', gridMedia);
  app.use('/api/timeline-sort/media', timelineMedia);
  app.use('/api/players', playerPhotos);
  app.use('/api', requirePow);
  app.use('/api/admin/timeline-news', timelineNewsAdmin);
  app.use('/api/admin/location', adminLocationRoutes);
  // Screenshot bodies must be handled before the generic 64 KiB JSON/body gate.
  app.use('/api/location/submissions', locationSubmissionRoutes);
  app.post(['/api/admin/timeline-sort/import','/api/admin/grid/import','/api/admin/grid/database/import','/api/admin/grid/media'], requireAuth, requireAdmin,
    rejectOversizedBody(catalogImportBytes), parseJsonOnce(`${catalogImportBytes}b`));
  const adminDataPaths = ['/api/admin/players/import', '/api/admin/card-link/careers','/api/admin/timeline-sort/media'];
  app.use(adminDataPaths, requireAuth, requireAdmin);
  app.use(
    adminDataPaths,
    rejectOversizedBody(config.adminImportBodyLimitBytes),
    parseJsonOnce(`${config.adminImportBodyLimitBytes}b`)
  );
  app.use('/api', rejectOversizedBody(64 * 1024), parseJsonOnce('64kb'));

  app.use('/api/auth', authRoutes);
  app.use('/api/players', playerRoutes);
  app.use('/api/game', gameRoutes);
  app.use('/api/daily-challenge', dailyChallengeRoutes);
  app.use('/api/location', locationRoutes);
  app.use('/api/grid', gridRoutes);
  app.use('/api/admin/grid',gridAdmin);
  app.use('/api/admin/cs-chain', chainAdmin);
  app.use('/api/timeline-sort', timelineRoutes);
  app.use('/api/admin/timeline-sort', timelineAdmin);
  app.use('/api/card-link', cardRoutes);
  app.use('/api/admin/card-link', adminCardRoutes);
  app.use('/api/stats', statsRoutes);
  app.use('/api/leaderboard', leaderboardRoutes);
  app.use('/api/announcements', announcementRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/location-assets', publicSubmissionAssetGuard,
    express.static(assetDirectory, { index: false, fallthrough: false, maxAge: '1y', immutable: true }));

  // 生产环境托管前端构建产物
  if (rawIndexHtml !== null) {
    const indexHtml = injectUmamiScript(rawIndexHtml, config.umami);
    app.use(express.static(clientDist, { index: false, setHeaders: setClientAssetCacheHeaders }));
    app.use(rejectMissingClientAsset);
    app.get(/^(?!\/api|\/socket\.io).*/, (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.type('html').send(indexHtml);
    });
  }

  app.use(errorHandler);

  const server = http.createServer(app);
  const io = new Server(server, socketServerOptions());
  const stopSocketTraffic = recordSocketTraffic(io);
  app.set('io', io);
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;
  let adapterPubClient: ReturnType<typeof duplicateRedisClient> = null;
  let adapterSubClient: ReturnType<typeof duplicateRedisClient> = null;
  io.use((_socket, next) => {
    if (shuttingDown) return next(new Error('SERVER_SHUTTING_DOWN'));
    next();
  });
  if (redisReady) {
    adapterPubClient = duplicateRedisClient('socket-adapter-pub');
    adapterSubClient = duplicateRedisClient('socket-adapter-sub');
    if (adapterPubClient && adapterSubClient) {
      await Promise.all([adapterPubClient.connect(), adapterSubClient.connect()]);
      io.adapter(createAdapter(adapterPubClient, adapterSubClient, socketAdapterOptions()));
    }
  }
  const stopSocket = setupSocket(io);
  const stopLocationSocket = setupLocationSocket(io);
  const stopCardSocket = setupCardSocket(io);
  const stopChainSocket = setupChainSocket(io);
  const stopTimelineSocket = setupTimelineSocket(io);
  const stopLocationDailyScheduler = startLocationDailyScheduler();
  const stopGridDailyScheduler = startDailyScheduler('grid', prepareGridDaily);
  const stopGridExpiry = startLeasedWorker('grid-expiry', 30_000, () => expireGridPractice(db));
  const stopLegacyCacheGc = startLeasedWorker('query-cache-legacy-gc', 60_000, expireLegacyCacheGenerations);

  server.listen(config.port, () => {
    console.log(`[server] 弗一把服务已启动: http://localhost:${config.port}`);
    console.log(`[server] allowed origins: ${config.corsOrigins.join(', ')}`);
  });

  const shutdown = async (signal: string): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      shuttingDown = true;
      console.log(`[server] 收到 ${signal},开始优雅退出`);
      stopRuntimeMonitor();
      stopSocketTraffic();
      await withTimeout(Promise.all([stopGridDailyScheduler(), stopGridExpiry()]), SHUTDOWN_TIMEOUT_MS, () => undefined)
        .catch((err) => console.error('[shutdown:grid-daily]', err));
      await withTimeout(stopLegacyCacheGc(), SHUTDOWN_TIMEOUT_MS, () => undefined)
        .catch((err) => console.error('[shutdown:query-cache-legacy-gc]', err));
      await withTimeout(stopLocationDailyScheduler(), SHUTDOWN_TIMEOUT_MS, () => undefined)
        .catch((err) => console.error('[shutdown:location-daily]', err));
      await stopLocationSocket();
      await stopChainSocket();
      await stopTimelineSocket();
      await stopCardSocket();
      const serverClosed = new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
      const socketClosed = new Promise<void>((resolve) => io.close(() => resolve()));
      await Promise.allSettled([
        withTimeout(serverClosed, SHUTDOWN_TIMEOUT_MS, () => server.closeAllConnections?.()),
        withTimeout(socketClosed, SHUTDOWN_TIMEOUT_MS, () => io.disconnectSockets(true)),
        withTimeout(stopMatchWorker(), SHUTDOWN_TIMEOUT_MS, () => undefined),
      ]);
      await withTimeout(stopSocket(), SHUTDOWN_TIMEOUT_MS, () => undefined).catch((err) => {
        console.error('[shutdown:socket-drain]', err);
      });

      await Promise.allSettled([
        withTimeout(
          adapterPubClient?.isOpen ? adapterPubClient.quit().then(() => undefined) : Promise.resolve(),
          SHUTDOWN_TIMEOUT_MS,
          () => undefined
        ),
        withTimeout(
          adapterSubClient?.isOpen ? adapterSubClient.quit().then(() => undefined) : Promise.resolve(),
          SHUTDOWN_TIMEOUT_MS,
          () => undefined
        ),
        withTimeout(closeRedis(), SHUTDOWN_TIMEOUT_MS, () => undefined),
        withTimeout(closePasswordWorkers(), SHUTDOWN_TIMEOUT_MS, () => undefined),
        withTimeout(db.destroy(), SHUTDOWN_TIMEOUT_MS, () => undefined),
      ]);
      console.log('[server] 优雅退出完成');
    })();
    return shutdownPromise;
  };
  const handleSignal = (signal: string) => {
    const forceExitTimer = setTimeout(() => {
      console.error('[server] 优雅退出超时,强制退出');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS * 2 + 2_000);
    void shutdown(signal)
      .then(() => {
        clearTimeout(forceExitTimer);
        process.exit(0);
      })
      .catch((err) => {
        clearTimeout(forceExitTimer);
        console.error('[server] 优雅退出失败:', err);
        process.exit(1);
      });
  };
  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));
}

main().catch((err) => {
  console.error('[server] 启动失败:', err);
  process.exit(1);
});
