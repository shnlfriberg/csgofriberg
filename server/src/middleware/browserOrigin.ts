import type { RequestHandler } from 'express';
import { config } from '../config';

/** Cookie mutations may originate only from the configured first-party browser. */
export const requireAllowedBrowserOrigin: RequestHandler = (req, res, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const origin = req.headers.origin;
    if (origin && !config.corsOrigins.includes(origin)) {
      res.status(403).json({ code: 'INVALID_ORIGIN' }); return;
    }
    if (req.headers['sec-fetch-site'] === 'cross-site' && !origin) {
      res.status(403).json({ code: 'INVALID_ORIGIN' }); return;
    }
  }
  next();
};
