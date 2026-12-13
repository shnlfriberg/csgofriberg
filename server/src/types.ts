export interface User {
  id: number;
  username: string;
  display_id: string | null;
  password_hash: string;
  role: 'user' | 'admin';
  token_version: number;
  matchmaking_restricted: boolean | number;
  email: string | null;
  email_verified_at: string | null;
  banned_at: string | null;
  created_at: string;
}

export interface Player {
  id: number;
  nickname: string;
  nationality: string;
  region: string;
  team: string;
  team_history: string[];
  age: number;
  role: string;
  major_championships: number;
  major_appearances: number;
  difficulties?: string[];
  is_active: boolean | number;
  is_enabled: boolean | number;
  created_at: string;
}

export type {
  AttributeFeedback,
  FeedbackLevel,
  GuessFeedback,
  HiddenAttributeFeedback,
  HiddenGuessFeedback,
  PlayerInfo,
} from '@friberg/shared-core';
