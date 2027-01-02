import { timingSafeEqual } from 'crypto';
import { Router, Request, Response } from 'express';
import { moduleReadCache } from '../information/cache/tabCache';
import { bufferStats, LogLevel, readBufferedLogs, tailFile } from '../utils/logBuffer';
import { getQueryGuardStats } from '../utils/mongoQueryGuard';

/**
 * GET /api/ops/logs — recent server logs for diagnostics.
 * Disabled (404) unless OPS_LOGS_KEY is set; callers send it as `x-ops-key`.
 *
 * Query: lines (default 300, max 5000) · level=debug|log|warn|error (minimum)
 *        q=<text filter> · since=<ISO time> · source=buffer|pm2
 */
const router = Router();

const LEVELS: LogLevel[] = ['debug', 'log', 'info', 'warn', 'error'];

function keyMatches(given: unknown): boolean {
  const expected = process.env.OPS_LOGS_KEY;
  if (!expected || typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

router.get('/logs', (req: Request, res: Response) => {
  if (!process.env.OPS_LOGS_KEY) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!keyMatches(req.headers['x-ops-key'])) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const limit = Math.min(Math.max(Number(req.query.lines) || 300, 1), 5000);
  const query = typeof req.query.q === 'string' && req.query.q ? req.query.q : undefined;
  const level = LEVELS.includes(req.query.level as LogLevel) ? (req.query.level as LogLevel) : undefined;
  const sinceRaw = typeof req.query.since === 'string' ? new Date(req.query.since) : undefined;
  const since = sinceRaw && !Number.isNaN(sinceRaw.getTime()) ? sinceRaw : undefined;

  res.setHeader('Cache-Control', 'no-store');
  const meta = {
    env: process.env.NODE_ENV || 'development',
    pid: process.pid,
    uptimeS: Math.round(process.uptime()),
    memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    cache: moduleReadCache.getStats(),
    queryGuard: getQueryGuardStats(),
  };

  if (req.query.source === 'pm2') {
    res.json({
      ...meta,
      source: 'pm2',
      out: tailFile(process.env.pm_out_log_path, limit, query),
      err: tailFile(process.env.pm_err_log_path, limit, query),
    });
    return;
  }

  res.json({
    ...meta,
    source: 'buffer',
    buffer: bufferStats(),
    lines: readBufferedLogs({ limit, minLevel: level, query, since }),
  });
});

export default router;
