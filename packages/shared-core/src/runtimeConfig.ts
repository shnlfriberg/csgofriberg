export interface RuntimeModeAvailability {
  leaderboard: boolean;
  locationSubmissions: boolean;
  timeline: { entry: boolean; newGames: boolean };
  cardLink: {
    enabled: boolean;
    scenes: { practice: boolean; daily: boolean; friend: boolean; ranked: boolean };
  };
}

export interface RuntimeConfigResponse {
  locationSubmissions: { enabled: boolean };
  geetest: { enabled: boolean; captchaId?: string };
  features: { leaderboard: boolean };
  modes: RuntimeModeAvailability;
}
