import { Router, Response } from 'express';
import { authenticate, AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { moduleReadCache } from '../information/cache/tabCache';
import { getQueryGuardStats } from '../utils/mongoQueryGuard';
import { LOAD_BURST_HEADER, LOAD_BURST_KEY } from '../utils/loadBurst';
import { signAuthToken } from '../utils/jwt';
import { LOADTEST_EMAIL_DOMAIN } from '../services/loadTestUsers';

/**
 * POST /api/admin/load-burst
 * Admin-only burst that mimics N users opening the app together.
 * Read-only. One run at a time.
 */
const router = Router();

const JOURNEY: Array<{ path: string; kind: 'heavy' | 'simple' }> = [
  { path: '/tasks/summary?page=1&pageSize=50', kind: 'heavy' },
  { path: '/tasks/counts', kind: 'heavy' },
  { path: '/workspace/focus', kind: 'heavy' },
  { path: '/tasks/approval/bucket', kind: 'heavy' },
  { path: '/notifications/unread', kind: 'simple' },
  { path: '/departments', kind: 'simple' },
  { path: '/chat/conversations', kind: 'simple' },
];

type Hit = {
  path: string;
  kind: 'heavy' | 'simple';
  status: number;
  ms: number;
};

let running = false;

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function summarize(hits: Hit[]) {
  const byPath = new Map<string, Hit[]>();
  for (const hit of hits) {
    const list = byPath.get(hit.path) ?? [];
    list.push(hit);
    byPath.set(hit.path, list);
  }
  return [...byPath.entries()].map(([path, rows]) => {
    const times = rows.map((r) => r.ms).sort((a, b) => a - b);
    const ok = rows.filter((r) => r.status >= 200 && r.status < 300).length;
    const busy = rows.filter((r) => r.status === 503).length;
    return {
      path,
      kind: rows[0]?.kind ?? 'simple',
      count: rows.length,
      ok,
      failed: rows.length - ok,
      busy,
      slow: rows.filter((r) => r.ms >= 1000).length,
      p50: percentile(times, 50),
      p95: percentile(times, 95),
      max: times[times.length - 1] ?? 0,
    };
  });
}

async function hit(
  base: string,
  token: string,
  step: { path: string; kind: 'heavy' | 'simple' },
): Promise<Hit> {
  const started = Date.now();
  try {
    const res = await fetch(`${base}${step.path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        [LOAD_BURST_HEADER]: LOAD_BURST_KEY,
      },
    });
    return { path: step.path, kind: step.kind, status: res.status, ms: Date.now() - started };
  } catch {
    return { path: step.path, kind: step.kind, status: 0, ms: Date.now() - started };
  }
}

async function tokensForBurst(adminToken: string, users: number): Promise<{ tokens: string[]; mode: 'load-test-users' | 'admin-token' }> {
  const accounts = await prisma.user.findMany({
    where: { email: { endsWith: `@${LOADTEST_EMAIL_DOMAIN}` }, active: true },
    select: { id: true, role: true, organizationId: true, tokenVersion: true },
    take: users,
    orderBy: { email: 'asc' },
  });
  if (accounts.length >= Math.min(users, 2)) {
    const tokens = accounts.slice(0, users).map((user) =>
      signAuthToken({
        userId: user.id,
        role: user.role,
        organizationId: user.organizationId ?? undefined,
        tv: user.tokenVersion ?? 0,
      }),
    );
    while (tokens.length < users) tokens.push(tokens[tokens.length % accounts.length]);
    return { tokens, mode: 'load-test-users' };
  }
  return { tokens: Array.from({ length: users }, () => adminToken), mode: 'admin-token' };
}

router.post('/load-burst', authenticate, async (req: AuthRequest, res: Response) => {
  if (!req.user || (req.user.role !== 'admin' && !req.user.isSuperAdmin)) {
    res.status(403).json({ error: 'Admin only' });
    return;
  }
  if (running) {
    res.status(409).json({ error: 'A load burst is already running' });
    return;
  }
  const requested = Number(req.body?.users);
  const users = Math.min(Math.max(Number.isFinite(requested) ? Math.floor(requested) : 100, 1), 100);
  const auth = String(req.headers.authorization || '');
  const adminToken = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!adminToken) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  running = true;
  const startedAt = Date.now();
  const guardBefore = getQueryGuardStats();
  let inFlight = 0;
  let peakInFlight = 0;
  const hits: Hit[] = [];
  const port = Number(process.env.PORT) || 3001;
  const base = `http://127.0.0.1:${port}/api`;

  try {
    const { tokens, mode } = await tokensForBurst(adminToken, users);
    await Promise.all(
      tokens.map(async (token) => {
        for (const step of JOURNEY) {
          inFlight += 1;
          if (inFlight > peakInFlight) peakInFlight = inFlight;
          const result = await hit(base, token, step);
          inFlight -= 1;
          hits.push(result);
        }
      }),
    );

    const ok = hits.filter((h) => h.status >= 200 && h.status < 300).length;
    const busy = hits.filter((h) => h.status === 503).length;
    const heavy = hits.filter((h) => h.kind === 'heavy');
    const simple = hits.filter((h) => h.kind === 'simple');

    res.json({
      users,
      mode,
      journey: JOURNEY,
      startedAt: new Date(startedAt).toISOString(),
      durationMs: Date.now() - startedAt,
      peakInFlight,
      requests: {
        total: hits.length,
        ok,
        failed: hits.length - ok,
        busy,
        slow: hits.filter((h) => h.ms >= 1000).length,
      },
      heavy: {
        total: heavy.length,
        ok: heavy.filter((h) => h.status >= 200 && h.status < 300).length,
        slow: heavy.filter((h) => h.ms >= 1000).length,
        max: Math.max(0, ...heavy.map((h) => h.ms)),
      },
      simple: {
        total: simple.length,
        ok: simple.filter((h) => h.status >= 200 && h.status < 300).length,
        slow: simple.filter((h) => h.ms >= 1000).length,
        max: Math.max(0, ...simple.map((h) => h.ms)),
      },
      byPath: summarize(hits),
      queryGuardBefore: guardBefore,
      queryGuardAfter: getQueryGuardStats(),
      cache: moduleReadCache.getStats(),
      memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    });
  } catch {
    res.status(500).json({ error: 'Load burst failed' });
  } finally {
    running = false;
  }
});

export default router;
