import dotenv from 'dotenv';
import path from 'path';
import crypto from 'crypto';
import { z } from 'zod';
import { resolveUmamiConfig } from './services/umami';
import { projectRoot } from './paths';

const repoEnvPath = path.join(projectRoot, '.env');

// Vitest and isolated runners supply their own storage and credentials. Never
// fill their missing SMTP/API settings from a maintainer's real .env file.
if (process.env.NODE_ENV !== 'test') dotenv.config({ path: repoEnvPath });

const dbClientSchema = z.enum(['sqlite', 'pg']);
const trimmedNonEmpty = z.string().trim().min(1);
const finiteNumberSchema = z.string().trim().min(1).transform(Number).pipe(z.number().finite());
const integerSchema = z.string().trim().min(1).transform(Number).pipe(z.number().int());
const positiveSafeIntSchema = z
  .string()
  .trim()
  .min(1)
  .transform(Number)
  .pipe(z.number().int().positive().max(Number.MAX_SAFE_INTEGER));

function parseIntEnv(
  raw: string | undefined,
  fallback: number,
  bounds?: { min?: number; max?: number; rejectOutOfRange?: boolean }
): number {
  const parsed = integerSchema.safeParse(raw);
  if (!parsed.success) return fallback;
  let value = parsed.data;
  if (bounds?.rejectOutOfRange) {
    if ((bounds.min !== undefined && value < bounds.min) || (bounds.max !== undefined && value > bounds.max)) {
      return fallback;
    }
    return value;
  }
  if (bounds?.min !== undefined) value = Math.max(bounds.min, value);
  if (bounds?.max !== undefined) value = Math.min(bounds.max, value);
  return value;
}

function parseNumberEnv(
  raw: string | undefined,
  fallback: number,
  bounds?: { min?: number; max?: number }
): number {
  const parsed = finiteNumberSchema.safeParse(raw);
  if (!parsed.success) return fallback;
  let value = parsed.data;
  if (bounds?.min !== undefined) value = Math.max(bounds.min, value);
  if (bounds?.max !== undefined) value = Math.min(bounds.max, value);
  return value;
}

function parsePositiveSafeIntEnv(raw: string | undefined, fallback: number): number {
  const parsed = positiveSafeIntSchema.safeParse(raw);
  return parsed.success ? parsed.data : fallback;
}

function parseOptionalStringEnv(raw: string | undefined): string | undefined {
  const parsed = trimmedNonEmpty.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

const configuredDbClient = dbClientSchema.parse((process.env.DB_CLIENT || 'sqlite').trim());
const configuredJwtSecret = parseOptionalStringEnv(process.env.JWT_SECRET);
const configuredGuestIdSalt = parseOptionalStringEnv(process.env.GUEST_ID_SALT);
const unsafeJwtSecrets = new Set(['dev-secret', 'change-me-in-production']);
const jwtSecret = configuredJwtSecret || crypto.randomBytes(48).toString('base64url');
const configuredPowDifficulty = parseIntEnv(process.env.POW_DIFFICULTY, 17);
const configuredPowRegisterDifficulty = parseIntEnv(
  process.env.POW_REGISTER_DIFFICULTY,
  Math.min(24, configuredPowDifficulty + 2)
);
const configuredEmailAllowedSuffixes = (process.env.EMAIL_ALLOWED_SUFFIXES || '')
  .split(',')
  .map((suffix) => suffix.trim().toLowerCase().replace(/^@/, ''))
  .filter(Boolean);
const configuredDisplayIdForbiddenTokens = (process.env.DISPLAY_ID_FORBIDDEN_TOKENS ?? '')
  .split(',')
  .map((token) => token.trim().toUpperCase())
  .filter(Boolean);
const configuredGeeTestCaptchaId = parseOptionalStringEnv(process.env.GEETEST_CAPTCHA_ID) || '';
const configuredGeeTestPrivateKey = parseOptionalStringEnv(process.env.GEETEST_PRIVATE_KEY) || '';
const invalidDisplayIdForbiddenToken = configuredDisplayIdForbiddenTokens.find(
  (token) => !/^[0-9A-Z]{2,5}$/.test(token)
);
if (invalidDisplayIdForbiddenToken) {
  throw new Error('DISPLAY_ID_FORBIDDEN_TOKENS_MUST_BE_2_TO_5_BASE36_CHARACTERS');
}

export const config = {
  port: parseIntEnv(process.env.PORT, 3000, { min: 0, max: 65535 }),
  jwtSecret,
  guestIdSalt: configuredGuestIdSalt || jwtSecret,
  displayIdForbiddenTokens: [...new Set(configuredDisplayIdForbiddenTokens)],
  dbClient: configuredDbClient,
  dbUrl: process.env.DB_URL || './data/csgofriberg.sqlite3',
  dbPoolMin: parseIntEnv(process.env.DB_POOL_MIN, 2, { min: 0 }),
  dbPoolMax: parseIntEnv(process.env.DB_POOL_MAX, 20, { min: 1 }),
  dbAcquireTimeoutMs: parseNumberEnv(process.env.DB_ACQUIRE_TIMEOUT_MS, 3000, { min: 500 }),
  trustProxy: process.env.TRUST_PROXY === 'true',
  redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
  redisPrefix: process.env.REDIS_PREFIX || 'csgofriberg:',
  redisRequired: process.env.REDIS_REQUIRED === 'true',
  redisCommandTimeoutMs: parseNumberEnv(process.env.REDIS_COMMAND_TIMEOUT_MS, 1500, { min: 100 }),
  roomLockWaitMs: parseNumberEnv(process.env.ROOM_LOCK_WAIT_MS, 1_000, { min: 100, max: 5_000 }),
  passwordWorkers: parseIntEnv(process.env.PASSWORD_WORKERS, 2, { min: 1, max: 4 }),
  passwordQueueLimit: parseIntEnv(process.env.PASSWORD_QUEUE_LIMIT, 64, { min: 8 }),
  bcryptRounds: parseIntEnv(process.env.BCRYPT_ROUNDS, 10, { min: 10, max: 12 }),
  adminImportBodyLimitBytes: parseIntEnv(
    process.env.ADMIN_IMPORT_BODY_LIMIT_BYTES,
    16 * 1024 * 1024,
    { min: 64 * 1024, rejectOutOfRange: true }
  ),
  email: {
    host: parseOptionalStringEnv(process.env.EMAIL_SMTP_HOST) || '',
    port: parseIntEnv(process.env.EMAIL_SMTP_PORT, 587, { min: 1, max: 65535 }),
    secure: process.env.EMAIL_SMTP_SECURE === 'true',
    startTls: process.env.EMAIL_SMTP_STARTTLS !== 'false',
    username: parseOptionalStringEnv(process.env.EMAIL_SMTP_USERNAME) || '',
    password: process.env.EMAIL_SMTP_PASSWORD || '',
    from: parseOptionalStringEnv(process.env.EMAIL_FROM) || '',
    allowedSuffixes: configuredEmailAllowedSuffixes,
    verifyTtlSeconds: parseNumberEnv(process.env.EMAIL_VERIFY_TTL_SECONDS, 1800, { min: 300 }),
  },
  geetest: {
    enabled: Boolean(configuredGeeTestCaptchaId && configuredGeeTestPrivateKey),
    captchaId: configuredGeeTestCaptchaId,
    privateKey: configuredGeeTestPrivateKey,
    validateUrl: parseOptionalStringEnv(process.env.GEETEST_VALIDATE_URL) || 'https://gcaptcha4.geetest.com/validate',
    timeoutMs: parseNumberEnv(process.env.GEETEST_TIMEOUT_MS, 3_000, { min: 1_000, max: 10_000 }),
  },
  cheatAnalysis: {
    apiUrl: parseOptionalStringEnv(process.env.CHEAT_ANALYSIS_API_URL) || '',
    apiToken: parseOptionalStringEnv(process.env.CHEAT_ANALYSIS_API_TOKEN) || '',
    timeoutMs: parseNumberEnv(process.env.CHEAT_ANALYSIS_TIMEOUT_MS, 15_000, { min: 1_000, max: 30_000 }),
  },
  disconnectForfeitMs: parseNumberEnv(process.env.DISCONNECT_FORFEIT_MS, 30_000, { min: 100 }),
  matchReadyTimeoutMs: 30_000,
  powDifficulty: configuredPowDifficulty,
  powRegisterDifficulty: configuredPowRegisterDifficulty,
  powChallengeTtlSeconds: parseIntEnv(process.env.POW_CHALLENGE_TTL_SECONDS, 120, { min: 1 }),
  powTokenTtlSeconds: parseIntEnv(process.env.POW_TOKEN_TTL_SECONDS, 600, { min: 1 }),
  showLeaderboard: process.env.SHOW_LEADERBOARD !== 'false',
  /** Verified accounts may contribute; operators can close new uploads immediately. */
  locationSubmissionsEnabled: process.env.LOCATION_SUBMISSIONS_ENABLED !== 'false',
  umami: resolveUmamiConfig({
    websiteId: process.env.UMAMI_WEBSITE_ID,
    scriptUrl: process.env.UMAMI_SCRIPT_URL,
  }),
  corsOrigins: (process.env.CORS_ORIGINS || 'http://localhost:5173')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  /**
   * Typed live accessors for path/storage/telemetry env overrides.
   * Getters read `process.env` dynamically so isolated integration tests that
   * stub environment variables between test cases remain effective.
   */
  storage: {
    get locationAssetDir(): string {
      return path.resolve(
        parseOptionalStringEnv(process.env.LOCATION_ASSET_DIR) ||
          path.join(projectRoot, 'data/location-assets')
      );
    },
    get locationLimits() {
      return {
        assets: parsePositiveSafeIntEnv(process.env.LOCATION_ASSET_MAX_BYTES, 20 * 1024 ** 3),
        stages: parsePositiveSafeIntEnv(process.env.LOCATION_STAGE_MAX_BYTES, 8 * 1024 ** 3),
        ownerStages: parsePositiveSafeIntEnv(process.env.LOCATION_OWNER_STAGE_MAX_BYTES, 4 * 1024 ** 3),
        hourlyInput: parsePositiveSafeIntEnv(process.env.LOCATION_UPLOAD_HOURLY_BYTES, 128 * 1024 ** 2),
        minimumFree: parsePositiveSafeIntEnv(process.env.LOCATION_UPLOAD_MIN_FREE_BYTES, 256 * 1024 ** 2),
      };
    },
    get locationSubmissionLimits() {
      return {
        totalPending: parsePositiveSafeIntEnv(process.env.LOCATION_SUBMISSION_MAX_PENDING, 1000),
        privateBytes: parsePositiveSafeIntEnv(process.env.LOCATION_SUBMISSION_MAX_BYTES, 512 * 1024 ** 2),
        ownerDaily: parsePositiveSafeIntEnv(process.env.LOCATION_SUBMISSION_OWNER_DAILY, 60),
        totalDaily: parsePositiveSafeIntEnv(process.env.LOCATION_SUBMISSION_TOTAL_DAILY, 1000),
      };
    },
    get timelineFactCatalogPath(): string | undefined {
      return parseOptionalStringEnv(process.env.TIMELINE_FACT_CATALOG_PATH);
    },
    get timelineFactReviewPath(): string {
      return parseOptionalStringEnv(process.env.TIMELINE_FACT_REVIEW_PATH) || 'data/timeline-fact-reviews.sqlite3';
    },
  },
  metrics: {
    get roomKernelByteSample(): number {
      return parseIntEnv(process.env.ROOM_KERNEL_BYTE_SAMPLE, 16, { min: 1 });
    },
  },
};

export function validateProductionConfig(): void {
  if (!Number.isInteger(config.powDifficulty) || config.powDifficulty < 16 || config.powDifficulty > 24) {
    throw new Error('POW_DIFFICULTY_MUST_BE_BETWEEN_16_AND_24');
  }
  if (
    !Number.isInteger(config.powRegisterDifficulty) ||
    config.powRegisterDifficulty < 16 ||
    config.powRegisterDifficulty > 24
  ) {
    throw new Error('POW_REGISTER_DIFFICULTY_MUST_BE_BETWEEN_16_AND_24');
  }
  if (config.powRegisterDifficulty <= config.powDifficulty) {
    throw new Error('POW_REGISTER_DIFFICULTY_MUST_EXCEED_POW_DIFFICULTY');
  }
  if (Boolean(config.cheatAnalysis.apiUrl) !== Boolean(config.cheatAnalysis.apiToken)) {
    throw new Error('CHEAT_ANALYSIS_API_URL_AND_TOKEN_MUST_BE_CONFIGURED_TOGETHER');
  }
  if (process.env.NODE_ENV !== 'production') return;
  if (Boolean(configuredGeeTestCaptchaId) !== Boolean(configuredGeeTestPrivateKey)) {
    throw new Error('GEETEST_CAPTCHA_ID_AND_PRIVATE_KEY_MUST_BE_CONFIGURED_TOGETHER');
  }
  if (!config.geetest.enabled) {
    throw new Error('GEETEST_MUST_BE_CONFIGURED_IN_PRODUCTION');
  }
  if (
    !configuredJwtSecret ||
    Buffer.byteLength(configuredJwtSecret, 'utf8') < 32 ||
    unsafeJwtSecrets.has(configuredJwtSecret)
  ) {
    throw new Error('JWT_SECRET_MUST_BE_AT_LEAST_32_RANDOM_BYTES');
  }
  if (configuredGuestIdSalt && Buffer.byteLength(configuredGuestIdSalt, 'utf8') < 32) {
    throw new Error('GUEST_ID_SALT_MUST_BE_AT_LEAST_32_RANDOM_BYTES');
  }
  if (config.dbClient !== 'pg') throw new Error('POSTGRESQL_REQUIRED_IN_PRODUCTION');
  if (!config.redisRequired) throw new Error('REDIS_REQUIRED_MUST_BE_TRUE_IN_PRODUCTION');
}
