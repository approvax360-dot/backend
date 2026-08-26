import { Prisma, SubtaskStatus } from '@prisma/client';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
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

const openBeyondSlaWhere = (
  taskFilter: Prisma.TaskWhereInput,
  slaThreshold: Date
): Prisma.TaskWhereInput => ({
  AND: [
    taskFilter,
    {
      OR: [
        { status: 'open', createdAt: { lt: slaThreshold } },
        {
          subtasks: {
            some: {
              status: SubtaskStatus.pending,
              createdAt: { lt: slaThreshold },
            },
          },
        },
      ],
    },
  ],
});

const overdueWhere = (
  taskFilter: Prisma.TaskWhereInput,
  slaThreshold: Date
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
        {
          subtasks: {
            some: {
              AND: [
                { dueDate: { not: null } },
                { dueDate: { lt: slaThreshold } },
                { status: { not: SubtaskStatus.completed } },
              ],
            },
          },
        },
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
  return prisma.task.count({
    where: openBeyondSlaWhere(taskFilter as Prisma.TaskWhereInput, slaThreshold),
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
  const where = overdueWhere(taskFilter as Prisma.TaskWhereInput, slaThreshold);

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
  const baseWhere = {
    status: 'pending' as const,
    task: {
      status: { in: ['pending_approval', 'completed'] as string[] },
      ...taskNested,
    },
  };

  const oneDayAgo = subDays(now, 1);
  const threeDaysAgo = subDays(now, 3);

  const [total, lessThan1Day, oneToThreeDays, moreThan3Days] = await Promise.all([
    prisma.taskApprover.count({ where: baseWhere }),
    prisma.taskApprover.count({
      where: {
        ...baseWhere,
        task: { ...baseWhere.task, createdAt: { gte: oneDayAgo } },
      },
    }),
    prisma.taskApprover.count({
      where: {
        ...baseWhere,
        task: { ...baseWhere.task, createdAt: { gte: threeDaysAgo, lt: oneDayAgo } },
      },
    }),
    prisma.taskApprover.count({
      where: {
        ...baseWhere,
        task: { ...baseWhere.task, createdAt: { lt: threeDaysAgo } },
      },
    }),
  ]);

  return {
    total,
    breakdown: { lessThan1Day, oneToThreeDays, moreThan3Days },
  };
}

export async function countPendingDocuments(req: AuthRequest): Promise<number> {
  const orgId = getUserOrganizationId(req);
  return prisma.documentApprover.count({
    where: {
      status: 'pending',
      ...(orgId && {
        document: {
          project: { organizationId: orgId },
        },
      }),
    },
  });
}

export { openBeyondSlaWhere, overdueWhere };
