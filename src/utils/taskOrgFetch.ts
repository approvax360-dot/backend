/**
 * Track B — robust org-source loading for tasks.
 *
 * Why this exists: Task.creator is a REQUIRED relation. If a task's creatorId
 * points at a deleted User (dangling FK — which real production data has), any
 * query that SELECTs the nested `creator` relation throws:
 *   "Inconsistent query result: Field creator is required to return data, got null".
 * That kills whole findMany batches.
 *
 * So we never traverse nested relations here. We select scalar foreign keys and
 * resolve each org via batched id lookups (user/department/project), which
 * simply omit missing ids. A task whose creator was deleted contributes no
 * creator-org and falls through precedence — exactly the desired behavior.
 */
import { deriveTaskOrganizationId, TaskOrgSources } from './taskOrgDerivation';

export interface RawTaskRow {
  id: string;
  parentTaskId?: string | null;
  organizationId?: string | null;
  creatorId?: string | null;
  assigneeId?: string | null;
  departmentId?: string | null;
  projectId?: string | null;
}

/** Scalar-only select — safe against dangling required relations. */
export const RAW_TASK_SELECT = {
  id: true,
  parentTaskId: true,
  organizationId: true,
  creatorId: true,
  assigneeId: true,
  departmentId: true,
  projectId: true,
} as const;

/**
 * Resolve TaskOrgSources for a batch of raw task rows via batched id lookups.
 *
 * @param resolveParents when true, also resolves each recurring child's parent
 *        org (persisted parent.organizationId, else derived from the parent's
 *        own sources). One level deep — recurring parents are not themselves
 *        children.
 */
export async function buildTaskOrgSources(
  prisma: any,
  rows: RawTaskRow[],
  opts: { resolveParents?: boolean } = {},
): Promise<Map<string, TaskOrgSources>> {
  const userIds = new Set<string>();
  const deptIds = new Set<string>();
  const projIds = new Set<string>();
  const parentIds = new Set<string>();

  for (const r of rows) {
    if (r.creatorId) userIds.add(r.creatorId);
    if (r.assigneeId) userIds.add(r.assigneeId);
    if (r.departmentId) deptIds.add(r.departmentId);
    if (r.projectId) projIds.add(r.projectId);
    if (opts.resolveParents && r.parentTaskId) parentIds.add(r.parentTaskId);
  }

  const [users, depts, projs] = await Promise.all([
    userIds.size
      ? prisma.user.findMany({ where: { id: { in: [...userIds] } }, select: { id: true, organizationId: true } })
      : Promise.resolve([]),
    deptIds.size
      ? prisma.department.findMany({ where: { id: { in: [...deptIds] } }, select: { id: true, organizationId: true } })
      : Promise.resolve([]),
    projIds.size
      ? prisma.project.findMany({ where: { id: { in: [...projIds] } }, select: { id: true, organizationId: true } })
      : Promise.resolve([]),
  ]);

  const userOrg = new Map<string, string | null>(users.map((u: any) => [u.id, u.organizationId ?? null]));
  const deptOrg = new Map<string, string | null>(depts.map((d: any) => [d.id, d.organizationId ?? null]));
  const projOrg = new Map<string, string | null>(projs.map((p: any) => [p.id, p.organizationId ?? null]));

  const parentOrg = new Map<string, string | null>();
  if (opts.resolveParents && parentIds.size) {
    const parents: RawTaskRow[] = await prisma.task.findMany({
      where: { id: { in: [...parentIds] } },
      select: RAW_TASK_SELECT,
    });
    const parentSources = await buildTaskOrgSources(prisma, parents, { resolveParents: false });
    for (const p of parents) {
      const persisted = p.organizationId ?? null;
      const derived = persisted ?? deriveTaskOrganizationId(parentSources.get(p.id)!).organizationId;
      parentOrg.set(p.id, derived);
    }
  }

  const out = new Map<string, TaskOrgSources>();
  for (const r of rows) {
    out.set(r.id, {
      id: r.id,
      parentTaskId: r.parentTaskId ?? null,
      creator: r.creatorId ? { organizationId: userOrg.get(r.creatorId) ?? null } : null,
      assignee: r.assigneeId ? { organizationId: userOrg.get(r.assigneeId) ?? null } : null,
      department: r.departmentId ? { organizationId: deptOrg.get(r.departmentId) ?? null } : null,
      project: r.projectId ? { organizationId: projOrg.get(r.projectId) ?? null } : null,
      parentOrganizationId: r.parentTaskId ? parentOrg.get(r.parentTaskId) ?? null : null,
    });
  }
  return out;
}
