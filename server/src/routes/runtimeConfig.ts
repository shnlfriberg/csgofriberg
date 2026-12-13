import { Router } from 'express';
import type { RuntimeConfigResponse, RuntimeModeAvailability } from '@friberg/shared-core';
import { config } from '../config';
import { db } from '../db/knex';
import { GAME_MODULES } from '../games/registry';
import { asyncHandler } from '../middleware/common';
import { cached, RUNTIME_CONFIG_MODES_CACHE_KEY } from '../services/queryCache';

export { RUNTIME_CONFIG_MODES_CACHE_KEY };

const DEFAULT_CATALOG_MODES: Pick<RuntimeModeAvailability, 'timeline' | 'cardLink'> = {
  timeline: { entry: true, newGames: true },
  cardLink: {
    enabled: false,
    scenes: { practice: true, daily: true, friend: true, ranked: true },
  },
};

async function loadCatalogModes(): Promise<Pick<RuntimeModeAvailability, 'timeline' | 'cardLink'>> {
  const parts = await Promise.all(
    GAME_MODULES.flatMap((mod) => (mod.runtimeAvailability ? [mod.runtimeAvailability(db)] : [])),
  );
  const merged: Record<string, unknown> = {
    timeline: { ...DEFAULT_CATALOG_MODES.timeline },
    cardLink: {
      enabled: DEFAULT_CATALOG_MODES.cardLink.enabled,
      scenes: { ...DEFAULT_CATALOG_MODES.cardLink.scenes },
    },
  };
  for (const part of parts) {
    Object.assign(merged, part);
  }
  return merged as Pick<RuntimeModeAvailability, 'timeline' | 'cardLink'>;
}

const router = Router();

router.get(
  '/',
  asyncHandler(async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const catalogModes = await cached(
      RUNTIME_CONFIG_MODES_CACHE_KEY,
      10,
      loadCatalogModes,
      { localTtlMs: 5_000, staleSeconds: 60 },
    );
    const payload: RuntimeConfigResponse = {
      locationSubmissions: { enabled: config.locationSubmissionsEnabled },
      geetest: {
        enabled: config.geetest.enabled,
        ...(config.geetest.enabled ? { captchaId: config.geetest.captchaId } : {}),
      },
      features: { leaderboard: config.showLeaderboard },
      modes: {
        leaderboard: config.showLeaderboard,
        locationSubmissions: config.locationSubmissionsEnabled,
        ...catalogModes,
      },
    };
    res.json(payload);
  }),
);

export default router;
