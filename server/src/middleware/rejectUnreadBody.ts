import type { RequestHandler } from 'express';

/** Do not drain an attacker's unfinished body after an early auth/rate rejection. */
export const closeRejectedBody: RequestHandler = (req, res, next) => {
  res.once('finish', () => {
    if (res.statusCode >= 400 && !req.complete) req.destroy();
  });
  next();
};
