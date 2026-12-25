import { Prisma, SubtaskStatus } from '@prisma/client';
import { AuthRequest } from '../middleware/auth';
import prisma, { NOT_SNAG_TASK } from '../database';
import {
  buildTaskOrganizationFilter,
  buildTaskOrganizationFilterV2,
  getUserOrganizationId,
} from '../utils/organizationFilter';
import { isV2 } from '../utils/featureFlags';
import { subDays, startOfDay, differenceInDays } from 'date-fns';

export type ExecutiveSlaConfig = {
  openSlaDays: number;
  overdueSlaDays: number;
  approvalSlaHours: number;
  resubmissionSlaCycles: number;
  criticalOpenThreshold: number;
  criticalOverdueThreshold: number;
  criticalPendingThreshold: number;
  warningOpenThreshold: number;
  warningOverdueThreshold: number;
  warningPendingThreshold: number;
};

const DEFAULT_SLA: ExecutiveSlaConfig = {
  openSlaDays: 2,
  overdueSlaDays: 3,
  approvalSlaHours: 48,
  resubmissionSlaCycles: 2,
  criticalOpenThreshold: 5,
  criticalOverdueThreshold: 5,
  criticalPendingThreshold: 10,
  warningOpenThreshold: 2,
  warningOverdueThreshold: 2,
  warningPendingThreshold: 5,
};

/** Indexed Task.organizationId equality when available; legacy OR filter as fallback. */
export async function buildExecutiveTaskFilter(req: AuthRequest): Promise<Record<string, unknown>> {
  if (isV2('task')) {
    return buildTaskOrganizationFilterV2(req);
  }

  const orgId = getUserOrganizationId(req);
  if (orgId) {
    return { organizationId: orgId };
  }

  try {
    return await buildTaskOrganizationFilter(req);
  } catch {
    return {};
  }
}

/** Task-scoping clause for nested taskApprover / documentApprover filters. */
export function buildExecutiveTaskNestedFilter(req: AuthRequest): Record<string, unknown> {
  const orgId = getUserOrganizationId(req);
  if (!orgId) return {};
  if (isV2('task')) {
    return { organizationId: orgId };
  }
  return { organizationId: orgId };
}

export async function getExecutiveSlaConfig(
  organizationId: string | null | undefined
): Promise<ExecutiveSlaConfig> {
  if (!organizationId) return DEFAULT_SLA;

  try {
    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { settings: true },
    });
    if (org?.settings) {
      const settings = JSON.parse(org.settings);
      return {
        openSlaDays: settings.sla?.openSlaDays ?? DEFAULT_SLA.openSlaDays,
        overdueSlaDays: settings.sla?.overdueSlaDays ?? DEFAULT_SLA.overdueSlaDays,
        approvalSlaHours: settings.sla?.approvalSlaHours ?? DEFAULT_SLA.approvalSlaHours,
        resubmissionSlaCycles: settings.sla?.resubmissionSlaCycles ?? DEFAULT_SLA.resubmissionSlaCycles,
        criticalOpenThreshold: settings.sla?.criticalOpenThreshold ?? DEFAULT_SLA.criticalOpenThreshold,
        criticalOverdueThreshold:
          settings.sla?.criticalOverdueThreshold ?? DEFAULT_SLA.criticalOverdueThreshold,
        criticalPendingThreshold:
          settings.sla?.criticalPendingThreshold ?? DEFAULT_SLA.criticalPendingThreshold,
        warningOpenThreshold: settings.sla?.warningOpenThreshold ?? DEFAULT_SLA.warningOpenThreshold,
        warningOverdueThreshold:
          settings.sla?.warningOverdueThreshold ?? DEFAULT_SLA.warningOverdueThreshold,
        warningPendingThreshold:
          settings.sla?.warningPendingThreshold ?? DEFAULT_SLA.warningPendingThreshold,
      };
    }
  } catch (error) {
    console.error('[ExecutiveQuery] SLA config parse error:', error);
  }

  return DEFAULT_SLA;
}

/**
 * Parent task ids for a subtask condition. Prisma runs `subtasks: { some }` as a $lookup over
 * every org task; resolving ids from the indexed subtask fields first keeps the task count indexed.
 */
async function parentTaskIdsWhere(where: Prisma.SubtaskWhereInput): Promise<string[]> {
  const rows = await prisma.subtask.findMany({
    where,
    select: { parentTaskId: true },
    distinct: ['parentTaskId'],
  });
  return rows.map((r) => r.parentTaskId);
}

const openBeyondSlaWhere = (
  taskFilter: Prisma.TaskWhereInput,
  slaThreshold: Date,
  subtaskParentIds: string[]
): Prisma.TaskWhereInput => ({
  AND: [
    taskFilter,
    {
      OR: [
        { status: 'open', createdAt: { lt: slaThreshold } },
        ...(subtaskParentIds.length ? [{ id: { in: subtaskParentIds } }] : []),
      ],
    },
  ],
});

const overdueWhere = (
  taskFilter: Prisma.TaskWhereInput,
  slaThreshold: Date,
  subtaskParentIds: string[]
): Prisma.TaskWhereInput => ({
  AND: [
    taskFilter,
    {
      OR: [
        {
          status: 'overdue',
          OR: [
            { AND: [{ dueDate: { not: null } }, { dueDate: { lt: slaThreshold } }] },
            { dueDate: null, createdAt: { lt: slaThreshold } },
          ],
        },
        {
          status: { in: ['open', 'in_progress'] },
          OR: [
            { AND: [{ dueDate: { not: null } }, { dueDate: { lt: slaThreshold } }] },
            { dueDate: null, createdAt: { lt: slaThreshold } },
          ],
        },
        ...(subtaskParentIds.length ? [{ id: { in: subtaskParentIds } }] : []),
      ],
    },
  ],
});

/** Fast KPI count — DB count only (no findMany + JS filter). */
export async function countOpenBeyondSla(
  taskFilter: Record<string, unknown>,
  slaConfig: ExecutiveSlaConfig
): Promise<number> {
  const slaThreshold = startOfDay(subDays(new Date(), slaConfig.openSlaDays));
  const parentIds = await parentTaskIdsWhere({
    status: SubtaskStatus.pending,
    createdAt: { lt: slaThreshold },
  });
  return prisma.task.count({
    where: openBeyondSlaWhere(taskFilter as Prisma.TaskWhereInput, slaThreshold, parentIds),
  });
}

/**
 * Fast overdue KPI — count via where clause; severity from dueDate/createdAt only
 * (no nested subtask payload on the snapshot hot path).
 */
export async function countOverdueBeyondSla(
  taskFilter: Record<string, unknown>,
  slaConfig: ExecutiveSlaConfig
): Promise<{ count: number; topSeverity?: 'critical' | 'high' | 'medium' }> {
  const now = new Date();
  const slaThreshold = startOfDay(subDays(now, slaConfig.overdueSlaDays));
  const parentIds = await parentTaskIdsWhere({
    dueDate: { not: null, lt: slaThreshold },
    status: { not: SubtaskStatus.completed },
  });
  const where = overdueWhere(taskFilter as Prisma.TaskWhereInput, slaThreshold, parentIds);

  const [count, sample] = await Promise.all([
    prisma.task.count({ where }),
    prisma.task.findMany({
      where,
      select: { dueDate: true, createdAt: true },
      take: 50,
      orderBy: { dueDate: 'asc' },
    }),
  ]);

  let maxOverdueBy = 0;
  for (const task of sample) {
    const overdueBy = differenceInDays(now, task.dueDate || task.createdAt);
    if (overdueBy > maxOverdueBy) maxOverdueBy = overdueBy;
  }

  const topSeverity =
    maxOverdueBy > 5 ? 'critical' : maxOverdueBy > 3 ? 'high' : maxOverdueBy > 0 ? 'medium' : undefined;

  return { count, topSeverity };
}

export async function countPendingApprovalsSummary(
  req: AuthRequest,
  now = new Date()
): Promise<{
  total: number;
  breakdown: { lessThan1Day: number; oneToThreeDays: number; moreThan3Days: number };
}> {
  const taskNested = buildExecutiveTaskNestedFilter(req);

  // Approver-first: a `task: {...}` filter on taskApprover becomes a $lookup over every row.
  const pending = await prisma.taskApprover.findMany({
    where: { status: 'pending' },
    select: { taskId: true },
  });
  const candidateIds = [...new Set(pending.map((p) => p.taskId))];
  const tasks = candidateIds.length
    ? await prisma.task.findMany({
        where: {
          id: { in: candidateIds },
          status: { in: ['pending_approval', 'completed'] },
          ...taskNested,
          AND: [NOT_SNAG_TASK],
        },
        select: { id: true, createdAt: true },
      })
    : [];
  const createdAtById = new Map(tasks.map((t) => [t.id, t.createdAt.getTime()]));

  const oneDayAgo = subDays(now, 1).getTime();
  const threeDaysAgo = subDays(now, 3).getTime();
  let total = 0;
  let lessThan1Day = 0;
  let oneToThreeDays = 0;
  let moreThan3Days = 0;
  for (const p of pending) {
    const createdAt = createdAtById.get(p.taskId);
    if (createdAt === undefined) continue;
    total++;
    if (createdAt >= oneDayAgo) lessThan1Day++;
    else if (createdAt >= threeDaysAgo) oneToThreeDays++;
    else moreThan3Days++;
  }

  return {
    total,
    breakdown: { lessThan1Day, oneToThreeDays, moreThan3Days },
  };
}

/** Task ids with a pending approver matching `taskWhere`, resolved approver-first (no $lookup). */
export async function pendingApprovalTaskIds(taskWhere: Prisma.TaskWhereInput): Promise<string[]> {
  const rows = await prisma.taskApprover.findMany({
    where: { status: 'pending' },
    select: { taskId: true },
    distinct: ['taskId'],
  });
  if (rows.length === 0) return [];
  const tasks = await prisma.task.findMany({
    where: { AND: [taskWhere, { id: { in: rows.map((r) => r.taskId) } }] },
    select: { id: true },
  });
  return tasks.map((t) => t.id);
}

/** Document ids with a pending approver matching `documentWhere`, resolved approver-first. */
export async function pendingApprovalDocumentIds(
  documentWhere: Prisma.DocumentWhereInput
): Promise<string[]> {
  const rows = await prisma.documentApprover.findMany({
    where: { status: 'pending' },
    select: { documentId: true },
    distinct: ['documentId'],
  });
  if (rows.length === 0) return [];
  const docs = await prisma.document.findMany({
    where: { AND: [documentWhere, { id: { in: rows.map((r) => r.documentId) } }] },
    select: { id: true },
  });
  return docs.map((d) => d.id);
}

export async function countPendingDocuments(req: AuthRequest): Promise<number> {
  const orgId = getUserOrganizationId(req);
  if (!orgId) {
    return prisma.documentApprover.count({ where: { status: 'pending' } });
  }

  const [projects, pending] = await Promise.all([
    prisma.project.findMany({ where: { organizationId: orgId }, select: { id: true } }),
    prisma.documentApprover.findMany({ where: { status: 'pending' }, select: { documentId: true } }),
  ]);
  if (projects.length === 0 || pending.length === 0) return 0;

  const docs = await prisma.document.findMany({
    where: {
      id: { in: [...new Set(pending.map((p) => p.documentId))] },
      projectId: { in: projects.map((p) => p.id) },
    },
    select: { id: true },
  });
  const orgDocIds = new Set(docs.map((d) => d.id));
  return pending.filter((p) => orgDocIds.has(p.documentId)).length;
}

export { openBeyondSlaWhere, overdueWhere };
