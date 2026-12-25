import { AuthRequest } from '../middleware/auth';
import prisma, { NOT_SNAG_TASK } from '../database';
import { getUserOrganizationId } from '../utils/organizationFilter';
import {
  buildExecutiveTaskFilter,
  buildExecutiveTaskNestedFilter,
  countOpenBeyondSla,
  countOverdueBeyondSla,
  countPendingApprovalsSummary,
  countPendingDocuments,
  getExecutiveSlaConfig,
  type ExecutiveSlaConfig,
} from './executiveQueryService';
import { subDays, startOfDay, differenceInDays } from 'date-fns';

export type ControlTowerSnapshot = {
  pendingApprovals: {
    total: number;
    breakdown: { lessThan1Day: number; oneToThreeDays: number; moreThan3Days: number };
  };
  overdue: { count: number; slaDays: number; topSeverity?: 'critical' | 'high' | 'medium' };
  pendingDocs: { count: number };
  criticalSla: { count: number; slaDays: number };
  generatedAt: string;
};

export async function buildControlTowerSnapshot(req: AuthRequest): Promise<ControlTowerSnapshot> {
  const slaConfig = await getExecutiveSlaConfig(req.user!.organizationId);
  const taskFilter = await buildExecutiveTaskFilter(req);

  const [criticalSlaCount, overdueResult, pendingApprovals, pendingDocsCount] = await Promise.all([
    countOpenBeyondSla(taskFilter, slaConfig),
    countOverdueBeyondSla(taskFilter, slaConfig),
    countPendingApprovalsSummary(req),
    countPendingDocuments(req),
  ]);

  return {
    pendingApprovals,
    overdue: {
      count: overdueResult.count,
      slaDays: slaConfig.overdueSlaDays,
      topSeverity: overdueResult.topSeverity,
    },
    pendingDocs: { count: pendingDocsCount },
    criticalSla: { count: criticalSlaCount, slaDays: slaConfig.openSlaDays },
    generatedAt: new Date().toISOString(),
  };
}

export type DepartmentHealthRow = {
  id: string;
  name: string;
  totalTasks: number;
  openBeyondSla: number;
  overdueBeyondSla: number;
  pendingApprovals: number;
  openBeyondSlaPercent: number;
  overdueBeyondSlaPercent: number;
  status: 'good' | 'warning' | 'critical';
  statusLabel: string;
};

export async function buildDepartmentHealthSummary(req: AuthRequest) {
  const taskFilter = await buildExecutiveTaskFilter(req);
  const slaConfig = await getExecutiveSlaConfig(req.user!.organizationId);
  const orgId = getUserOrganizationId(req);
  const now = new Date();
  const openSlaThreshold = startOfDay(subDays(now, slaConfig.openSlaDays));
  const overdueSlaThreshold = startOfDay(subDays(now, slaConfig.overdueSlaDays));
  const taskNested = buildExecutiveTaskNestedFilter(req);

  const statusThresholds = {
    critical: {
      openBeyondSla: slaConfig.criticalOpenThreshold,
      overdueBeyondSla: slaConfig.criticalOverdueThreshold,
      pendingApprovals: slaConfig.criticalPendingThreshold,
    },
    warning: {
      openBeyondSla: slaConfig.warningOpenThreshold,
      overdueBeyondSla: slaConfig.warningOverdueThreshold,
      pendingApprovals: slaConfig.warningPendingThreshold,
    },
  };

  const [departments, pendingApproverRows] = await Promise.all([
    prisma.department.findMany({
      where: orgId ? { organizationId: orgId } : {},
      select: { id: true, name: true },
    }),
    prisma.taskApprover.findMany({ where: { status: 'pending' }, select: { taskId: true } }),
  ]);

  // Approver-first instead of a per-department `task: {...}` relation filter ($lookup per row).
  const candidateIds = [...new Set(pendingApproverRows.map((r) => r.taskId))];
  const pendingTasks = candidateIds.length
    ? await prisma.task.findMany({
        where: {
          id: { in: candidateIds },
          status: { in: ['pending_approval', 'completed'] },
          departmentId: { not: null },
          ...taskNested,
          AND: [NOT_SNAG_TASK],
        },
        select: { id: true, departmentId: true },
      })
    : [];
  const deptByTaskId = new Map(pendingTasks.map((t) => [t.id, t.departmentId as string]));
  const pendingByDept = new Map<string, number>();
  for (const row of pendingApproverRows) {
    const deptId = deptByTaskId.get(row.taskId);
    if (deptId) pendingByDept.set(deptId, (pendingByDept.get(deptId) ?? 0) + 1);
  }

  const healthData: DepartmentHealthRow[] = await Promise.all(
    departments.map(async (dept) => {
      const deptTaskFilter = { ...taskFilter, departmentId: dept.id };

      const pendingApprovals = pendingByDept.get(dept.id) ?? 0;
      const [totalTasks, openBeyondSla, overdueBeyondSla] = await Promise.all([
        prisma.task.count({ where: deptTaskFilter }),
        prisma.task.count({
          where: {
            ...deptTaskFilter,
            status: 'open',
            createdAt: { lt: openSlaThreshold },
          },
        }),
        prisma.task.count({
          where: {
            ...deptTaskFilter,
            OR: [
              {
                status: 'overdue',
                OR: [
                  { AND: [{ dueDate: { not: null } }, { dueDate: { lt: overdueSlaThreshold } }] },
                  { dueDate: null, createdAt: { lt: overdueSlaThreshold } },
                ],
              },
              {
                status: { in: ['open', 'in_progress'] },
                OR: [
                  { AND: [{ dueDate: { not: null } }, { dueDate: { lt: overdueSlaThreshold } }] },
                  { dueDate: null, createdAt: { lt: overdueSlaThreshold } },
                ],
              },
            ],
          },
        }),
      ]);

      const openBeyondSlaPercent = totalTasks > 0 ? Math.round((openBeyondSla / totalTasks) * 100) : 0;
      const overdueBeyondSlaPercent = totalTasks > 0 ? Math.round((overdueBeyondSla / totalTasks) * 100) : 0;

      let status: 'good' | 'warning' | 'critical' = 'good';
      if (
        openBeyondSla > statusThresholds.critical.openBeyondSla ||
        overdueBeyondSla > statusThresholds.critical.overdueBeyondSla ||
        pendingApprovals > statusThresholds.critical.pendingApprovals
      ) {
        status = 'critical';
      } else if (
        openBeyondSla > statusThresholds.warning.openBeyondSla ||
        overdueBeyondSla > statusThresholds.warning.overdueBeyondSla ||
        pendingApprovals > statusThresholds.warning.pendingApprovals
      ) {
        status = 'warning';
      }

      return {
        id: dept.id,
        name: dept.name,
        totalTasks,
        openBeyondSla,
        overdueBeyondSla,
        pendingApprovals,
        openBeyondSlaPercent,
        overdueBeyondSlaPercent,
        status,
        statusLabel: status === 'critical' ? 'Critical' : status === 'warning' ? 'Warning' : 'Good',
      };
    })
  );

  const statusOrder = { critical: 0, warning: 1, good: 2 };
  healthData.sort((a, b) => {
    const statusDiff = statusOrder[a.status] - statusOrder[b.status];
    if (statusDiff !== 0) return statusDiff;
    const aTotal = a.openBeyondSla + a.overdueBeyondSla + a.pendingApprovals;
    const bTotal = b.openBeyondSla + b.overdueBeyondSla + b.pendingApprovals;
    return bTotal - aTotal;
  });

  return {
    departments: healthData,
    summary: {
      total: healthData.length,
      good: healthData.filter((d) => d.status === 'good').length,
      warning: healthData.filter((d) => d.status === 'warning').length,
      critical: healthData.filter((d) => d.status === 'critical').length,
    },
    slaConfig: {
      openSlaDays: slaConfig.openSlaDays,
      overdueSlaDays: slaConfig.overdueSlaDays,
      thresholds: statusThresholds,
    },
  };
}
