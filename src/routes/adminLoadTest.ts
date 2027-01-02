import { Router, Response } from 'express';
import { authenticate, AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { moduleReadCache } from '../information/cache/tabCache';
import { getQueryGuardStats } from '../utils/mongoQueryGuard';
import { LOAD_BURST_HEADER, LOAD_BURST_KEY } from '../utils/loadBurst';
import { signAuthToken } from '../utils/jwt';
import {
  ensureLoadTestUsersForBurst,
  loadTestEmail,
  LOADTEST_EMAIL_DOMAIN,
} from '../services/loadTestUsers';

/**
 * POST /api/admin/load-burst
 * Admin-only burst: 100 distinct users open the app the same way a browser does.
 * Read-only after the sandbox accounts exist. One run at a time.
 */
const router = Router();

type Step = { method: 'GET' | 'POST'; path: string; kind: 'heavy' | 'simple' };

/** Same parallel waves a signed-in browser fires on app open and the tasks workspace. */
const STAGES: Step[][] = [
  [
    { method: 'GET', path: '/auth/verify', kind: 'simple' },
    { method: 'GET', path: '/organizations/current', kind: 'simple' },
    { method: 'GET', path: '/organizations/features', kind: 'simple' },
    { method: 'POST', path: '/events/ticket', kind: 'simple' },
    { method: 'GET', path: '/broadcasts/active', kind: 'simple' },
    { method: 'GET', path: '/notifications/unread', kind: 'simple' },
    { method: 'GET', path: '/approvals/count', kind: 'simple' },
    { method: 'GET', path: '/tasks/counts', kind: 'heavy' },
  ],
  [
    { method: 'GET', path: '/workspace/focus', kind: 'heavy' },
    { method: 'GET', path: '/tasks/summary?page=1&pageSize=50', kind: 'heavy' },
    { method: 'GET', path: '/projects', kind: 'simple' },
    { method: 'GET', path: '/settings/flags', kind: 'simple' },
    { method: 'GET', path: '/tasks?page=1&pageSize=50', kind: 'heavy' },
    { method: 'GET', path: '/approvals/pending?limit=20', kind: 'heavy' },
  ],
];

const JOURNEY = STAGES.flat();
const BROWSER_PARALLEL = 6;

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

async function hit(base: string, token: string, step: Step): Promise<Hit> {
  const started = Date.now();
  try {
    const res = await fetch(`${base}${step.path}`, {
      method: step.method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        [LOAD_BURST_HEADER]: LOAD_BURST_KEY,
      },
      body: step.method === 'POST' ? '{}' : undefined,
      signal: AbortSignal.timeout(30000),
    });
    await res.arrayBuffer();
    return { path: `${step.method} ${step.path}`, kind: step.kind, status: res.status, ms: Date.now() - started };
  } catch {
    return { path: `${step.method} ${step.path}`, kind: step.kind, status: 0, ms: Date.now() - started };
  }
}

async function runStage(
  base: string,
  token: string,
  stage: Step[],
  onStart: () => void,
  onEnd: () => void,
): Promise<Hit[]> {
  const hits: Hit[] = [];
  for (let i = 0; i < stage.length; i += BROWSER_PARALLEL) {
    const wave = stage.slice(i, i + BROWSER_PARALLEL);
    const waveHits = await Promise.all(
      wave.map(async (step) => {
        onStart();
        try {
          return await hit(base, token, step);
        } finally {
          onEnd();
        }
      }),
    );
    hits.push(...waveHits);
  }
  return hits;
}

async function tokensForBurst(organizationId: string, users: number): Promise<string[]> {
  await ensureLoadTestUsersForBurst(organizationId, users);
  const emails = Array.from({ length: users }, (_, i) => loadTestEmail(i + 1));
  const accounts = await prisma.user.findMany({
    where: { email: { in: emails }, active: true },
    select: { id: true, email: true, role: true, organizationId: true, tokenVersion: true },
  });
  const byEmail = new Map(accounts.map((user) => [user.email.toLowerCase(), user]));
  const tokens: string[] = [];
  for (const email of emails) {
    const user = byEmail.get(email);
    if (!user) continue;
    tokens.push(
      signAuthToken({
        userId: user.id,
        role: user.role,
        organizationId: user.organizationId ?? undefined,
        tv: user.tokenVersion ?? 0,
      }),
    );
  }
  return tokens;
}

router.get('/load-burst', authenticate, async (req: AuthRequest, res: Response) => {
  if (!req.user || (req.user.role !== 'admin' && !req.user.isSuperAdmin)) {
    res.status(403).json({ error: 'Admin only' });
    return;
  }
  const organizationId = req.user.organizationId;
  const ready = organizationId
    ? await prisma.user.count({
        where: { organizationId, active: true, email: { endsWith: `@${LOADTEST_EMAIL_DOMAIN}` } },
      })
    : 0;
  res.json({
    running,
    usersReady: ready,
    journey: JOURNEY.map((step) => `${step.method} ${step.path}`),
    browserParallel: BROWSER_PARALLEL,
  });
});

router.post('/load-burst', authenticate, async (req: AuthRequest, res: Response) => {
  if (!req.user || (req.user.role !== 'admin' && !req.user.isSuperAdmin)) {
    res.status(403).json({ error: 'Admin only' });
    return;
  }
  if (running) {
    res.status(409).json({ error: 'A load burst is already running' });
    return;
  }
  const organizationId = req.user.organizationId;
  if (!organizationId) {
    res.status(400).json({ error: 'Organization account required' });
    return;
  }
  const requested = Number(req.body?.users);
  const users = Math.min(Math.max(Number.isFinite(requested) ? Math.floor(requested) : 100, 1), 100);

  running = true;
  const startedAt = Date.now();
  const guardBefore = getQueryGuardStats();
  let inFlight = 0;
  let peakInFlight = 0;
  const hits: Hit[] = [];
  const port = req.socket.localPort || Number(process.env.PORT) || 3001;
  const base = `http://127.0.0.1:${port}/api`;

  try {
    const tokens = await tokensForBurst(organizationId, users);
    if (tokens.length < users) {
      res.status(500).json({ error: `Could not prepare ${users} distinct users` });
      return;
    }

    await Promise.all(
      tokens.map(async (token) => {
        for (const stage of STAGES) {
          const stageHits = await runStage(
            base,
            token,
            stage,
            () => {
              inFlight += 1;
              if (inFlight > peakInFlight) peakInFlight = inFlight;
            },
            () => {
              inFlight -= 1;
            },
          );
          hits.push(...stageHits);
        }
      }),
    );

    const ok = hits.filter((h) => h.status >= 200 && h.status < 300).length;
    const busy = hits.filter((h) => h.status === 503).length;
    const heavy = hits.filter((h) => h.kind === 'heavy');
    const simple = hits.filter((h) => h.kind === 'simple');

    res.json({
      users: tokens.length,
      distinctUsers: tokens.length,
      mode: 'load-test-users',
      journey: JOURNEY.map((step) => ({ path: `${step.method} ${step.path}`, kind: step.kind })),
      browserParallel: BROWSER_PARALLEL,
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
    if (!res.headersSent) res.status(500).json({ error: 'Load burst failed' });
  } finally {
    running = false;
  }
});

export default router;
