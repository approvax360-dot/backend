/**
 * Phase 2 — warm lookup cache on boot + idle Mongo keep-alive / re-warm.
 *
 * Uses the same cache keys as GET /users|/projects|/departments (slim defaults)
 * so the first real client request after restart/idle hits memory, not cold Atlas.
 */

import prisma from '../database';
import {
  buildCacheKey,
  fingerprintQuery,
  moduleReadCache,
  TAB_NS,
} from '../information/cache/tabCache';

const USER_LOOKUP_SELECT = {
  id: true,
  name: true,
  email: true,
  role: true,
  additionalRoles: true,
  departmentId: true,
  active: true,
  createdAt: true,
  updatedAt: true,
  department: { select: { id: true, name: true } },
} as const;

const PROJECT_LOOKUP_SELECT = {
  id: true,
  name: true,
  description: true,
  color: true,
  isArchived: true,
  pcsEnabled: true,
  createdById: true,
  organizationId: true,
  createdAt: true,
  updatedAt: true,
  createdBy: { select: { id: true, name: true, email: true } },
  _count: { select: { tasks: true, folders: true } },
} as const;

const DEPARTMENT_LOOKUP_SELECT = {
  id: true,
  name: true,
  parentId: true,
  organizationId: true,
  isDiscontinued: true,
  createdAt: true,
  updatedAt: true,
  parent: { select: { id: true, name: true } },
  children: { select: { id: true, name: true } },
  _count: { select: { users: true, tasks: true } },
} as const;

/** Default slim keys — must match controllers when flags are false. */
function usersKey(orgId: string): string {
  return buildCacheKey(
    TAB_NS.lookupUsers,
    orgId,
    fingerprintQuery([false, false]),
  );
}

function projectsKey(orgId: string): string {
  return buildCacheKey(
    TAB_NS.lookupProjects,
    orgId,
    fingerprintQuery([false]),
  );
}

function departmentsKey(orgId: string): string {
  return buildCacheKey(
    TAB_NS.lookupDepartments,
    orgId,
    fingerprintQuery([false]),
  );
}

export async function warmOrgLookups(orgId: string): Promise<void> {
  const [users, projects, departments] = await Promise.all([
    prisma.user.findMany({
      where: { organizationId: orgId, active: true },
      select: USER_LOOKUP_SELECT,
      orderBy: { createdAt: 'desc' },
    }),
    prisma.project.findMany({
      where: { organizationId: orgId, isArchived: false },
      select: PROJECT_LOOKUP_SELECT,
      orderBy: { createdAt: 'desc' },
    }),
    prisma.department.findMany({
      where: { organizationId: orgId },
      select: DEPARTMENT_LOOKUP_SELECT,
      orderBy: { name: 'asc' },
    }),
  ]);

  moduleReadCache.set(usersKey(orgId), users);
  moduleReadCache.set(projectsKey(orgId), projects);
  // Match GET /departments default: drop discontinued (legacy missing field kept)
  moduleReadCache.set(
    departmentsKey(orgId),
    departments.filter((d) => !d.isDiscontinued),
  );
}

async function listActiveOrgIds(maxOrgs: number): Promise<string[]> {
  const orgs = await prisma.organization.findMany({
    where: { status: { in: ['active', 'trial'] } },
    select: { id: true },
    orderBy: { updatedAt: 'desc' },
    take: maxOrgs,
  });
  return orgs.map((o) => o.id);
}

/** Light round-trip so Atlas / driver pool stay awake after idle. */
export async function pingMongo(): Promise<void> {
  await prisma.user.findFirst({
    select: { id: true },
  });
}

export interface LookupWarmOptions {
  /** Default true; set LOOKUP_WARM_ENABLED=false to disable. */
  enabled?: boolean;
  maxOrgs?: number;
  idleMs?: number;
  /** Re-run full lookup warm every N idle ticks (default 6 → 30m if idle=5m). */
  rewarmEveryTicks?: number;
}

let idleTimer: NodeJS.Timeout | null = null;
let idleTicks = 0;

/**
 * Boot: warm slim lookups for active orgs.
 * Idle: ping Mongo on an interval; periodically force re-warm so weekend
 * cold-starts don't pay multi-second first hits.
 */
export async function startLookupWarmAndIdleKeepAlive(
  options: LookupWarmOptions = {},
): Promise<void> {
  const enabled =
    options.enabled ??
    String(process.env.LOOKUP_WARM_ENABLED ?? 'true').toLowerCase() !== 'false';
  if (!enabled) {
    console.log('[lookup-warm] disabled (LOOKUP_WARM_ENABLED=false)');
    return;
  }

  const maxOrgs =
    options.maxOrgs ??
    Math.max(1, Number(process.env.LOOKUP_WARM_MAX_ORGS) || 25);
  const idleMs =
    options.idleMs ??
    Math.max(60_000, Number(process.env.LOOKUP_IDLE_MS) || 5 * 60 * 1000);
  const rewarmEveryTicks =
    options.rewarmEveryTicks ??
    Math.max(1, Number(process.env.LOOKUP_REWARM_EVERY) || 6);

  try {
    const orgIds = await listActiveOrgIds(maxOrgs);
    const started = Date.now();
    for (const orgId of orgIds) {
      try {
        await warmOrgLookups(orgId);
      } catch (err: any) {
        console.warn(
          `[lookup-warm] org=${orgId} failed:`,
          err?.message || err,
        );
      }
    }
    const stats = moduleReadCache.getStats();
    console.log(
      `[lookup-warm] boot warmed ${orgIds.length} org(s) in ${Date.now() - started}ms size=${stats.size}`,
    );
  } catch (err: any) {
    console.warn('[lookup-warm] boot failed:', err?.message || err);
  }

  if (idleTimer) {
    clearInterval(idleTimer);
    idleTimer = null;
  }

  idleTimer = setInterval(() => {
    void (async () => {
      idleTicks += 1;
      try {
        await pingMongo();
      } catch (err: any) {
        console.warn('[lookup-warm] idle ping failed:', err?.message || err);
        return;
      }

      const shouldRewarm =
        moduleReadCache.isEmpty || idleTicks % rewarmEveryTicks === 0;
      if (!shouldRewarm) return;

      try {
        const orgIds = await listActiveOrgIds(maxOrgs);
        for (const orgId of orgIds) {
          try {
            await warmOrgLookups(orgId);
          } catch (err: any) {
            console.warn(
              `[lookup-warm] rewarm org=${orgId} failed:`,
              err?.message || err,
            );
          }
        }
        console.log(
          `[lookup-warm] idle rewarm orgs=${orgIds.length} size=${moduleReadCache.getStats().size}`,
        );
      } catch (err: any) {
        console.warn('[lookup-warm] idle rewarm failed:', err?.message || err);
      }
    })();
  }, idleMs);

  if (typeof idleTimer.unref === 'function') {
    idleTimer.unref();
  }

  console.log(
    `[lookup-warm] idle keep-alive every ${Math.round(idleMs / 1000)}s (rewarm every ${rewarmEveryTicks} ticks)`,
  );
}

export function stopLookupWarmIdle(): void {
  if (idleTimer) {
    clearInterval(idleTimer);
    idleTimer = null;
  }
}
