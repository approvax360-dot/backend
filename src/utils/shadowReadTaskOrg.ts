/**
 * Track B — Phase B5: Shadow read for task org scoping.
 *
 * Runtime helper used during the shadow window: run the OLD scoping and the NEW
 * scoping side by side, compare the result id sets, log any mismatch, and SERVE
 * THE OLD RESULT (no behavior change for users until the flag flips in B6).
 *
 * "Permission compared" in the checklist = the shared access filter (RBAC) is
 * applied identically to both sides, so the only thing that can differ is the
 * tenant-scoping clause. That isolation is the whole point: a mismatch means the
 * org column disagrees with the legacy relation-based scoping for some row.
 *
 * Super-admin note (#3): both buildTaskOrganizationFilter and
 * buildTaskOrganizationFilterV2 return {} (no scoping) for super admins, so the
 * shadow read is a no-op diff for them — the bypass is preserved on both sides.
 */
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { buildTaskOrganizationFilterV2 } from './organizationFilter';

export interface ShadowDiff {
  matched: boolean;
  oldCount: number;
  newCount: number;
  onlyInOld: string[];
  onlyInNew: string[];
  at: string;
}

type Logger = (diff: ShadowDiff, context?: Record<string, unknown>) => void;

const defaultLogger: Logger = (diff, context) => {
  if (diff.matched) return;
  console.warn('[shadow-read] task org mismatch', JSON.stringify({ ...diff, context }));
};

/**
 * Compare old vs new scoping for a given access-filtered base where clause.
 *
 * @param req          the authenticated request (drives org + super-admin bypass)
 * @param sharedWhere  the access/RBAC + business filters common to both paths
 *                     (everything EXCEPT the tenant-scoping clause)
 * @param legacyOrgWhere the legacy tenant clause (OR relations + creatorId IN),
 *                     already built by the caller from the existing path
 * @returns the OLD result ids (to serve) plus the diff (logged)
 */
export async function shadowCompareTaskIds(
  req: AuthRequest,
  sharedWhere: Record<string, unknown>,
  legacyOrgWhere: Record<string, unknown>,
  logger: Logger = defaultLogger,
): Promise<{ oldIds: string[]; diff: ShadowDiff }> {
  const newOrgWhere = buildTaskOrganizationFilterV2(req);

  const [oldRows, newRows] = await Promise.all([
    prisma.task.findMany({
      where: { AND: [sharedWhere, legacyOrgWhere] },
      select: { id: true },
    }),
    prisma.task.findMany({
      // Super admin → newOrgWhere is {} → same unscoped set as legacy bypass.
      where: Object.keys(newOrgWhere).length > 0 ? { AND: [sharedWhere, newOrgWhere] } : sharedWhere,
      select: { id: true },
    }),
  ]);

  const oldIds = oldRows.map((r) => r.id);
  const oldSet = new Set(oldIds);
  const newSet = new Set(newRows.map((r) => r.id));

  const onlyInOld = oldIds.filter((id) => !newSet.has(id));
  const onlyInNew = [...newSet].filter((id) => !oldSet.has(id));

  const diff: ShadowDiff = {
    matched: onlyInOld.length === 0 && onlyInNew.length === 0,
    oldCount: oldSet.size,
    newCount: newSet.size,
    onlyInOld,
    onlyInNew,
    at: new Date().toISOString(),
  };

  logger(diff, { userId: req.user?.userId, organizationId: req.user?.organizationId, isSuperAdmin: req.user?.isSuperAdmin });

  return { oldIds, diff };
}
