import { api } from './client';

export interface Announcement {
  id: number;
  title: string;
  content: string;
  is_popup: boolean | number;
  created_at: string;
}

const CACHE_TTL_MS = 15_000;
let cached: { items: Announcement[]; expiresAt: number } | null = null;
let inFlight: Promise<Announcement[]> | null = null;

export function invalidateAnnouncements(): void {
  cached = null;
  inFlight = null;
}

export function fetchAnnouncements(): Promise<Announcement[]> {
  if (inFlight) return inFlight;
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.items);

  const request = api.get<Announcement[]>('/announcements')
    .then(({ data }) => {
      if (inFlight === request) cached = { items: data, expiresAt: Date.now() + CACHE_TTL_MS };
      return data;
    })
    .finally(() => {
      if (inFlight === request) inFlight = null;
    });
  inFlight = request;
  return request;
}
