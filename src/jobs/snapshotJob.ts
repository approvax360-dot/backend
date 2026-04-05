import prisma from '../database';
import { startOfDay, endOfDay, subDays, differenceInHours } from 'date-fns';

/**
 * Compute daily execution snapshots for all organizations and departments.
 * Designed to run nightly (e.g. 00:15 UTC) for the previous day.
 */
export async function computeDailySnapshots(targetDate?: Date): Promise<{ orgs: number; depts: number }> {
  const snapshotDay = targetDate ? startOfDay(targetDate) : startOfDay(subDays(new Date(), 1));
  const dayStart = startOfDay(snapshotDay);
  const dayEnd = endOfDay(snapshotDay);

  console.log(`[Snapshot] Computing snapshots for ${dayStart.toISOString().split('T')[0]}`);

  const orgs = await prisma.organization.findMany({
    where: { status: 'active' },
    select: { id: true },
  });

  let orgCount = 0;
  let deptCount = 0;

  for (const org of orgs) {
    try {
      const orgMetrics = await computeMetricsForScope(org.id, null, dayStart, dayEnd);

      await (prisma as any).dailyExecutionSnapshot.upsert({
        where: {
          snapshotDate_scope_scopeId: {
            snapshotDate: dayStart,
            scope: 'org',
            scopeId: org.id,
          },
        },
        create: {
          snapshotDate: dayStart,
          scope: 'org',
          scopeId: org.id,
          organizationId: org.id,
          ...orgMetrics,
        },
        update: orgMetrics,
      });
      orgCount++;

      const departments = await prisma.department.findMany({
        where: { organizationId: org.id, isDiscontinued: false },
        select: { id: true },
      });

      for (const dept of departments) {
        try {
          const deptMetrics = await computeMetricsForScope(org.id, dept.id, dayStart, dayEnd);

          await (prisma as any).dailyExecutionSnapshot.upsert({
            where: {
              snapshotDate_scope_scopeId: {
                snapshotDate: dayStart,
                scope: 'department',
                scopeId: dept.id,
              },
            },
            create: {
              snapshotDate: dayStart,
              scope: 'department',
              scopeId: dept.id,
              organizationId: org.id,
              ...deptMetrics,
            },
            update: deptMetrics,
          });
          deptCount++;
        } catch (deptErr) {
          console.error(`[Snapshot] Failed for dept ${dept.id}:`, deptErr);
        }
      }
    } catch (orgErr) {
      console.error(`[Snapshot] Failed for org ${org.id}:`, orgErr);
    }
  }

  console.log(`[Snapshot] Done — ${orgCount} orgs, ${deptCount} departments`);
  return { orgs: orgCount, depts: deptCount };
}

async function computeMetricsForScope(
  orgId: string,
  departmentId: string | null,
  dayStart: Date,
  dayEnd: Date
) {
  const orgFilter = buildScopeFilter(orgId, departmentId);

  const [tasksCreated, tasksCompleted, tasksApproved, overdueCount, openCount, resubmissionCount] =
    await Promise.all([
      prisma.task.count({
        where: { ...orgFilter, createdAt: { gte: dayStart, lte: dayEnd } },
      }),
      prisma.task.count({
        where: {
          ...orgFilter,
          status: { in: ['completed', 'approved'] },
          updatedAt: { gte: dayStart, lte: dayEnd },
        },
      }),
      prisma.task.count({
        where: {
          ...orgFilter,
          status: 'approved',
          updatedAt: { gte: dayStart, lte: dayEnd },
        },
      }),
      prisma.task.count({
        where: {
          ...orgFilter,
          status: { notIn: ['completed', 'approved', 'rejected'] },
          dueDate: { not: null, lt: dayEnd },
        },
      }),
      prisma.task.count({
        where: {
          ...orgFilter,
          status: { notIn: ['completed', 'approved', 'rejected'] },
        },
      }),
      prisma.task.count({
        where: {
          ...orgFilter,
          requiresResubmission: true,
          status: { in: ['changes_requested', 'rejected'] },
        },
      }),
    ]);

  // Avg approval turnaround for tasks approved that day
  let avgApprovalHours: number | null = null;
  const approvals = await prisma.taskApprover.findMany({
    where: {
      status: 'approved',
      actionAt: { gte: dayStart, lte: dayEnd },
      task: orgFilter,
    },
    include: {
      task: { select: { createdAt: true } },
    },
  });

  if (approvals.length > 0) {
    const totalHours = approvals.reduce((sum, a) => {
      if (a.actionAt && a.task.createdAt) {
        return sum + differenceInHours(a.actionAt, a.task.createdAt);
      }
      return sum;
    }, 0);
    avgApprovalHours = Math.round((totalHours / approvals.length) * 10) / 10;
  }

  return {
    tasksCreated,
    tasksCompleted,
    tasksApproved,
    overdueCount,
    openCount,
    avgApprovalHours,
    resubmissionCount,
  };
}

function buildScopeFilter(orgId: string, departmentId: string | null) {
  const base: any = {
    OR: [
      { creator: { organizationId: orgId } },
      { assignee: { organizationId: orgId } },
    ],
  };

  if (departmentId) {
    base.departmentId = departmentId;
  }

  return base;
}
