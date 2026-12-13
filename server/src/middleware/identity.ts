import type { Request } from 'express';
import { userNameFromUsername } from './auth';
import { HttpError } from './common';

export interface RequestOwner {
  key: string;
  userId: number | null;
  guestKey?: string | null;
  name: string;
}

export function requestOwner(req: Request): RequestOwner {
  if (req.user) {
    return {
      key: `u:${req.user.id}`,
      userId: req.user.id,
      name: userNameFromUsername(req.user.username),
    };
  }
  if (!req.guestKey) throw new HttpError(401, 'IDENTITY_REQUIRED');
  return {
    key: `g:${req.guestKey}`,
    userId: null,
    name: req.guestName || 'Guest',
  };
}
