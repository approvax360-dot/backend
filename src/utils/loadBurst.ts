import { randomBytes } from 'crypto';
import type { Request } from 'express';

/** Process-local header so an admin load burst can skip the failure limiter. */
export const LOAD_BURST_HEADER = 'x-load-burst';
export const LOAD_BURST_KEY = randomBytes(24).toString('hex');

export function isInternalLoadBurst(req: Request): boolean {
  if (req.headers[LOAD_BURST_HEADER] !== LOAD_BURST_KEY) return false;
  const remote = req.socket.remoteAddress || '';
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
}
