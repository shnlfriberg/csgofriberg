import { Router } from 'express';
import type { RuntimeConfigResponse, RuntimeModeAvailability } from '@friberg/shared-core';
import { config } from '../config';
import { db } from '../db/knex';
import { asyncHandler } from '../middleware/common';
import { cached } from '../services/queryCache';
import { cachedCardConfig } from '../card-link/operations';

export const RUNTIME_CONFIG_MODES_CACHE_KEY = 'runtime-config:modes:v1';

const DEFAULT_TIMELINE_AVAILABILITY: RuntimeModeAvailability['timeline'] = {
  entry: true,
  newGames: true,
};

const DEFAULT_CARD_LINK_AVAILABILITY: RuntimeModeAvailability['cardLink'] = {
  enabled: false,
  scenes: { practice: true, daily: true, friend: true, ranked: true },
};

async function loadTimelineAvailability(): Promise<RuntimeModeAvailability['timeline']> {
  try {
    const row = await db('timeline_catalog')
      .where({ id: 1 })
      .first('entry_enabled', 'games_enabled');
    if (!row) return { ...DEFAULT_TIMELINE_AVAILABILITY };
    return {
      entry: Boolean(row.entry_enabled),
      newGames: Boolean(row.games_enabled),
    };
  } catch {
    return { ...DEFAULT_TIMELINE_AVAILABILITY };
  }
}

async function loadCardLinkAvailability(): Promise<RuntimeModeAvailability['cardLink']> {
  try {
    const card = await cachedCardConfig();
    return {
      enabled: Boolean(card.enabled),
      scenes: {
        practice: Boolean(card.scenes.practice),
        daily: Boolean(card.scenes.daily),
        friend: Boolean(card.scenes.friend),
        ranked: Boolean(card.scenes.ranked),
      },
    };
  } catch {
    return {
      enabled: DEFAULT_CARD_LINK_AVAILABILITY.enabled,
      scenes: { ...DEFAULT_CARD_LINK_AVAILABILITY.scenes },
    };
  }
}

async function loadCatalogModes(): Promise<Pick<RuntimeModeAvailability, 'timeline' | 'cardLink'>> {
  const [timeline, cardLink] = await Promise.all([
    loadTimelineAvailability(),
    loadCardLinkAvailability(),
  ]);
  return { timeline, cardLink };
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
        timeline: catalogModes.timeline,
        cardLink: catalogModes.cardLink,
      },
    };
    res.json(payload);
  }),
);

export default router;
