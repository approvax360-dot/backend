import { NextFunction, Request, Response } from 'express';

/**
 * Per-IP limiter that counts only requests which FINISHED with an error (4xx/5xx,
 * excluding its own 429s), and blocks the IP once `max` such failures happen inside
 * `windowMs`.
 *
 * express-rate-limit's `skipSuccessfulRequests` counts every request on arrival and
 * refunds successes only when they finish, so a burst of slow-but-fine requests from
 * one IP (an office behind NAT, a load test) is blocked although nothing failed.
 */
export function failureRateLimiter(opts: {
  windowMs: number;
  max: number;
  code: string;
  message: string;
  retryAfterS: number;
  skip?: (req: Request) => boolean;
}) {
  const hits = new Map<string, { failures: number; resetAt: number }>();

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [ip, h] of hits) if (h.resetAt <= now) hits.delete(ip);
  }, Math.max(opts.windowMs, 30_000));
  if (typeof sweep.unref === 'function') sweep.unref();

  return (req: Request, res: Response, next: NextFunction): void => {
    if (opts.skip?.(req)) return next();
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    let h = hits.get(ip);
    if (h && h.resetAt <= now) {
      hits.delete(ip);
      h = undefined;
    }

    if (h && h.failures >= opts.max) {
      const retryAfter = Math.max(1, Math.min(opts.retryAfterS, Math.ceil((h.resetAt - now) / 1000)));
      res.set('Retry-After', String(retryAfter));
      res.status(429).json({ error: opts.message, code: opts.code, retryAfter });
      return;
    }

    res.on('finish', () => {
      if (res.statusCode < 400 || res.statusCode === 429) return;
      const t = Date.now();
      const cur = hits.get(ip);
      if (!cur || cur.resetAt <= t) hits.set(ip, { failures: 1, resetAt: t + opts.windowMs });
      else cur.failures++;
    });
    next();
  };
}
