/**
 * Load-test accounts (loadtest001..N@loadtest.approvax.test).
 *
 * Seeding: when LOADTEST_USERS_ENABLED=true, backend startup makes sure the accounts
 * exist in one org — a single count query when they already do, so redeploys and
 * restarts never recreate or reset them. Only missing accounts are inserted.
 *
 *   LOADTEST_USERS_ENABLED=true
 *   LOADTEST_USERS_COUNT=100            (default 100)
 *   LOADTEST_USERS_PASSWORD=LoadTest@123
 *   LOADTEST_ORG_SLUG=<slug>            (default: the org with the most users)
 *
 * Write scope: these accounts may read anything their org can, but may only create,
 * edit or delete their own tasks titled "[load-test] ..." assigned to themselves —
 * enforced server-side in `authenticate`, so a bad test script can't touch real data.
 */

import prisma from '../database';
import { hashPassword } from '../utils/password';

export const LOADTEST_EMAIL_DOMAIN = 'loadtest.approvax.test';
export const LOADTEST_TASK_PREFIX = '[load-test]';

const pad = (n: number) => String(n).padStart(3, '0');
export const loadTestEmail = (n: number) => `loadtest${pad(n)}@${LOADTEST_EMAIL_DOMAIN}`;

export function isLoadTestEmail(email: string | null | undefined): boolean {
  return typeof email === 'string' && email.toLowerCase().endsWith(`@${LOADTEST_EMAIL_DOMAIN}`);
}

async function resolveOrgId(): Promise<string | null> {
  const slug = process.env.LOADTEST_ORG_SLUG?.trim();
  if (slug) {
    const org = await prisma.organization.findUnique({ where: { slug }, select: { id: true } });
    if (!org) console.warn(`[load-test-users] LOADTEST_ORG_SLUG "${slug}" not found`);
    return org?.id ?? null;
  }
  const groups = await prisma.user.groupBy({
    by: ['organizationId'],
    where: { organizationId: { not: null }, active: true },
    _count: { _all: true },
  });
  groups.sort((a, b) => b._count._all - a._count._all);
  return groups[0]?.organizationId ?? null;
}

async function seedLoadTestUsers(organizationId: string, count: number): Promise<number> {
  const wanted = Array.from({ length: count }, (_, i) => loadTestEmail(i + 1));
  const existing = await prisma.user.findMany({ where: { email: { in: wanted } }, select: { email: true } });
  const have = new Set(existing.map((u) => u.email));
  const missing = wanted.filter((e) => !have.has(e));
  if (missing.length) {
    const password = await hashPassword(process.env.LOADTEST_USERS_PASSWORD || 'LoadTest@123');
    await prisma.user.createMany({
      data: missing.map((email) => ({
        name: `Load Test ${email.slice(8, 11)}`,
        email,
        password,
        role: 'assignee',
        organizationId,
        active: true,
      })),
    });
    console.log(`[load-test-users] created ${missing.length} accounts in org ${organizationId}`);
  }
  return prisma.user.count({
    where: { email: { in: wanted }, active: true, organizationId },
  });
}

export async function ensureLoadTestUsers(): Promise<void> {
  if (process.env.LOADTEST_USERS_ENABLED !== 'true') return;
  const count = Math.max(1, parseInt(process.env.LOADTEST_USERS_COUNT || '100', 10));

  const present = await prisma.user.count({ where: { email: { endsWith: `@${LOADTEST_EMAIL_DOMAIN}` } } });
  if (present >= count) {
    console.log(`[load-test-users] ${present} accounts present — nothing to seed`);
    return;
  }

  const organizationId = await resolveOrgId();
  if (!organizationId) {
    console.warn('[load-test-users] no organization to seed into — skipped');
    return;
  }

  await seedLoadTestUsers(organizationId, count);
}

/** Admin load page: make sure N distinct sandbox users exist in this organisation. */
export async function ensureLoadTestUsersForBurst(organizationId: string, count: number): Promise<number> {
  return seedLoadTestUsers(organizationId, count);
}

const TASK_ID_PATH = /^\/api\/tasks\/([0-9a-fA-F-]{24,36})(?:\/|$)/;

/**
 * Checks a load-test account's write against its sandbox. `reason` is set when it must be
 * refused; `ownTestTask` is true when the target is verified as the caller's own
 * "[load-test]" task (lets DELETE through, which normally needs an admin/membership grant).
 * Called from `authenticate` only for load-test users and non-GET requests.
 */
export async function checkLoadTestWrite(
  method: string,
  originalUrl: string,
  userId: string,
  body: any,
): Promise<{ reason: string | null; ownTestTask: boolean }> {
  const ownTestTask = { value: false };
  const reason = await loadTestWriteViolation(method, originalUrl, userId, body, ownTestTask);
  return { reason, ownTestTask: !reason && ownTestTask.value };
}

async function loadTestWriteViolation(
  method: string,
  originalUrl: string,
  userId: string,
  body: any,
  ownTestTask: { value: boolean },
): Promise<string | null> {
  const path = originalUrl.split('?')[0];
  if (path === '/api/events/ticket') return null;

  const keepsSandbox = () => {
    if (body?.title !== undefined && !String(body.title).startsWith(LOADTEST_TASK_PREFIX)) {
      return `Load-test task titles must start with "${LOADTEST_TASK_PREFIX}"`;
    }
    if (body?.assigneeId && body.assigneeId !== userId) return 'Load-test tasks can only be assigned to yourself';
    if (Array.isArray(body?.manualApprovers) && body.manualApprovers.length) return 'Load-test tasks cannot add approvers';
    return null;
  };

  if (method === 'POST' && path === '/api/tasks') {
    if (!String(body?.title ?? '').startsWith(LOADTEST_TASK_PREFIX)) {
      return `Load-test task titles must start with "${LOADTEST_TASK_PREFIX}"`;
    }
    return keepsSandbox();
  }

  const taskId = TASK_ID_PATH.exec(path)?.[1];
  if (taskId && (method === 'PATCH' || method === 'PUT' || method === 'DELETE')) {
    const task = await prisma.task.findUnique({ where: { id: taskId }, select: { creatorId: true, title: true } });
    if (!task) return null; // handler answers 404
    if (task.creatorId !== userId || !task.title.startsWith(LOADTEST_TASK_PREFIX)) {
      return 'Load-test accounts can only change their own load-test tasks';
    }
    ownTestTask.value = true;
    return keepsSandbox();
  }

  return 'Load-test accounts are read-only outside their own load-test tasks';
}
