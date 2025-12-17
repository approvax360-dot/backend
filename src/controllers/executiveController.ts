import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { getOrganizationUserIds, buildTaskOrganizationFilter } from '../utils/organizationFilter';
import { subDays, startOfDay, endOfDay, differenceInDays, differenceInHours } from 'date-fns';

// Cache for 60 seconds
const cache = new Map<string, { data: any; timestamp: number }>();
const CACHE_TTL = 60 * 1000; // 60 seconds

const getCached = (key: string) => {
  const cached = cache.get(key);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.data;
  }
  return null;
};

const setCached = (key: string, data: any) => {
  cache.set(key, { data, timestamp: Date.now() });
};

// Get SLA configuration from organization settings
const getSlaConfig = async (organizationId: string | null | undefined) => {
  const defaultSla = {
    openSlaDays: 2,
    overdueSlaDays: 3,
    approvalSlaHours: 48,
    resubmissionSlaCycles: 2,
  };

  if (!organizationId) return defaultSla;

  try {
    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { settings: true },
    });

    if (org?.settings) {
      const settings = JSON.parse(org.settings);
      return {
        openSlaDays: settings.sla?.openSlaDays || defaultSla.openSlaDays,
        overdueSlaDays: settings.sla?.overdueSlaDays || defaultSla.overdueSlaDays,
        approvalSlaHours: settings.sla?.approvalSlaHours || defaultSla.approvalSlaHours,
        resubmissionSlaCycles: settings.sla?.resubmissionSlaCycles || defaultSla.resubmissionSlaCycles,
      };
    }
  } catch (error) {
    console.error('Error parsing SLA config:', error);
  }

  return defaultSla;
};

// Build organization task filter
const buildOrgTaskFilter = async (req: AuthRequest) => {
  const orgUserIds = await getOrganizationUserIds(req);
  let orgTaskFilter: any = {};
  
  try {
    orgTaskFilter = await buildTaskOrganizationFilter(req);
  } catch (error) {
    console.error('Error building org task filter:', error);
    orgTaskFilter = {};
  }

  if (orgUserIds.length > 0) {
    return {
      AND: [
        {
          OR: [
            { creatorId: { in: orgUserIds } },
            { assigneeId: { in: orgUserIds } },
          ],
        },
        ...(Object.keys(orgTaskFilter).length > 0 ? [orgTaskFilter] : []),
      ],
    };
  }

  return orgTaskFilter;
};

/**
 * GET /api/executive/sla-summary
 * System health, tasks touched today, avg approval turnaround
 */
export const getSlaSummary = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const cacheKey = `sla-summary-${req.user!.organizationId || 'none'}`;
    const cached = getCached(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const orgUserIds = await getOrganizationUserIds(req);
    const taskFilter = await buildOrgTaskFilter(req);
    const now = new Date();
    const todayStart = startOfDay(now);
    const todayEnd = endOfDay(now);
    const weekStart = startOfDay(subDays(now, 7));

    // Tasks touched today (created, approved, closed)
    const tasksCreatedToday = await prisma.task.count({
      where: {
        ...taskFilter,
        createdAt: { gte: todayStart, lte: todayEnd },
      },
    });

    const tasksApprovedToday = await prisma.taskApprover.count({
      where: {
        status: 'approved',
        actionAt: { gte: todayStart, lte: todayEnd },
        ...(orgUserIds.length > 0 && {
          task: {
            creatorId: { in: orgUserIds },
          },
        }),
      },
    });

    const tasksCompletedToday = await prisma.task.count({
      where: {
        ...taskFilter,
        status: 'completed',
        updatedAt: { gte: todayStart, lte: todayEnd },
      },
    });

    // Average approval turnaround (rolling 7 days)
    const approvalsLastWeek = await prisma.taskApprover.findMany({
      where: {
        status: 'approved',
        actionAt: { gte: weekStart },
        ...(orgUserIds.length > 0 && {
          task: {
            creatorId: { in: orgUserIds },
          },
        }),
      },
      include: {
        task: true,
      },
    });

    let avgApprovalTime = 0;
    if (approvalsLastWeek.length > 0) {
      const totalHours = approvalsLastWeek.reduce((sum, approver) => {
        if (approver.actionAt && approver.task.createdAt) {
          return sum + differenceInHours(approver.actionAt, approver.task.createdAt);
        }
        return sum;
      }, 0);
      avgApprovalTime = Math.round(totalHours / approvalsLastWeek.length);
    }

    const result = {
      systemHealth: 'Stable',
      currentTime: now.toISOString(),
      tasksTouchedToday: {
        created: tasksCreatedToday,
        approved: tasksApprovedToday,
        completed: tasksCompletedToday,
        total: tasksCreatedToday + tasksApprovedToday + tasksCompletedToday,
      },
      avgApprovalTurnaround: avgApprovalTime, // in hours
    };

    setCached(cacheKey, result);
    res.json(result);
  } catch (error: any) {
    console.error('Error fetching SLA summary:', error);
    res.status(500).json({ error: 'Failed to fetch SLA summary' });
  }
};

/**
 * GET /api/executive/open-beyond-sla
 * Tasks in 'open' status for more than SLA days
 */
export const getOpenBeyondSla = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const cacheKey = `open-beyond-sla-${req.user!.organizationId || 'none'}`;
    const cached = getCached(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const taskFilter = await buildOrgTaskFilter(req);
    const slaConfig = await getSlaConfig(req.user!.organizationId);
    const slaThreshold = subDays(new Date(), slaConfig.openSlaDays);

    const tasks = await prisma.task.findMany({
      where: {
        ...taskFilter,
        status: 'open',
        createdAt: { lt: slaThreshold },
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    const result = {
      count: tasks.length,
      slaDays: slaConfig.openSlaDays,
      tasks: tasks.map((task) => ({
        id: task.id,
        title: task.title,
        department: task.department?.name || 'No Department',
        currentOwner: task.assignee?.name || task.creator.name,
        openSince: differenceInDays(new Date(), task.createdAt),
        createdAt: task.createdAt.toISOString(),
      })),
    };

    setCached(cacheKey, result);
    res.json(result);
  } catch (error: any) {
    console.error('Error fetching open beyond SLA:', error);
    res.status(500).json({ error: 'Failed to fetch open beyond SLA tasks' });
  }
};

/**
 * GET /api/executive/overdue
 * Tasks overdue by more than SLA days
 */
export const getOverdue = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const cacheKey = `overdue-${req.user!.organizationId || 'none'}`;
    const cached = getCached(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const taskFilter = await buildOrgTaskFilter(req);
    const slaConfig = await getSlaConfig(req.user!.organizationId);
    const now = new Date();
    const slaThreshold = subDays(now, slaConfig.overdueSlaDays);

    const tasks = await prisma.task.findMany({
      where: {
        ...taskFilter,
        assigneeId: { not: null },
        status: { in: ['open', 'in_progress', 'pending_approval'] },
        OR: [
          {
            dueDate: { lt: slaThreshold },
          },
          {
            dueDate: null,
            createdAt: { lt: slaThreshold },
          },
        ],
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
      },
      orderBy: { dueDate: 'asc' },
    });

    const result = {
      count: tasks.length,
      slaDays: slaConfig.overdueSlaDays,
      tasks: tasks.map((task) => {
        const dueDate = task.dueDate || task.createdAt;
        const overdueBy = differenceInDays(now, dueDate);
        return {
          id: task.id,
          title: task.title,
          assignedTo: task.assignee?.name || 'Unassigned',
          dueDate: task.dueDate?.toISOString() || null,
          overdueBy,
          severity: overdueBy > 5 ? 'critical' : overdueBy > 3 ? 'high' : 'medium',
          department: task.department?.name || 'No Department',
        };
      }),
    };

    setCached(cacheKey, result);
    res.json(result);
  } catch (error: any) {
    console.error('Error fetching overdue tasks:', error);
    res.status(500).json({ error: 'Failed to fetch overdue tasks' });
  }
};

/**
 * GET /api/executive/pending-approvals
 * Pending approvals grouped by time buckets
 */
export const getPendingApprovals = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const cacheKey = `pending-approvals-${req.user!.organizationId || 'none'}`;
    const cached = getCached(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const orgUserIds = await getOrganizationUserIds(req);
    const now = new Date();
    const oneDayAgo = subDays(now, 1);
    const threeDaysAgo = subDays(now, 3);

    const allPending = await prisma.taskApprover.findMany({
      where: {
        status: 'pending',
        ...(orgUserIds.length > 0 && {
          task: {
            creatorId: { in: orgUserIds },
          },
        }),
      },
      include: {
        task: {
          include: {
            creator: { select: { id: true, name: true, email: true } },
            assignee: { select: { id: true, name: true, email: true } },
            department: { select: { id: true, name: true } },
          },
        },
        approver: { select: { id: true, name: true, email: true, role: true } },
      },
      orderBy: { task: { createdAt: 'asc' } },
    });

    const grouped = {
      lessThan1Day: [] as any[],
      oneToThreeDays: [] as any[],
      moreThan3Days: [] as any[],
    };

    allPending.forEach((approver) => {
      const pendingSince = approver.task.createdAt;
      const daysPending = differenceInDays(now, pendingSince);

      const item = {
        id: approver.id,
        taskId: approver.taskId,
        taskTitle: approver.task.title,
        pendingWith: approver.approver.name,
        pendingWithRole: approver.approver.role,
        pendingSince: pendingSince.toISOString(),
        daysPending,
        department: approver.task.department?.name || 'No Department',
      };

      if (daysPending < 1) {
        grouped.lessThan1Day.push(item);
      } else if (daysPending <= 3) {
        grouped.oneToThreeDays.push(item);
      } else {
        grouped.moreThan3Days.push(item);
      }
    });

    // Group by approver
    const byApprover = new Map<string, any[]>();
    allPending.forEach((approver) => {
      const key = approver.approver.id;
      if (!byApprover.has(key)) {
        byApprover.set(key, []);
      }
      byApprover.get(key)!.push({
        taskId: approver.taskId,
        taskTitle: approver.task.title,
        daysPending: differenceInDays(now, approver.task.createdAt),
      });
    });

    const pendingWithWhom = Array.from(byApprover.entries()).map(([approverId, items]) => {
      const approver = allPending.find((a) => a.approver.id === approverId)!.approver;
      return {
        approverId,
        approverName: approver.name,
        approverRole: approver.role,
        pendingCount: items.length,
        longestPending: Math.max(...items.map((i) => i.daysPending)),
        items,
      };
    });

    const result = {
      total: allPending.length,
      breakdown: {
        lessThan1Day: grouped.lessThan1Day.length,
        oneToThreeDays: grouped.oneToThreeDays.length,
        moreThan3Days: grouped.moreThan3Days.length,
      },
      byTimeBucket: grouped,
      pendingWithWhom,
    };

    setCached(cacheKey, result);
    res.json(result);
  } catch (error: any) {
    console.error('Error fetching pending approvals:', error);
    res.status(500).json({ error: 'Failed to fetch pending approvals' });
  }
};

/**
 * GET /api/executive/pending-docs
 * Documents awaiting approval
 */
export const getPendingDocs = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const cacheKey = `pending-docs-${req.user!.organizationId || 'none'}`;
    const cached = getCached(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const orgUserIds = await getOrganizationUserIds(req);
    const orgTaskFilter = await buildTaskOrganizationFilter(req);

    const pendingApprovers = await prisma.documentApprover.findMany({
      where: {
        status: 'pending',
        ...(orgUserIds.length > 0 && {
          document: {
            createdById: { in: orgUserIds },
          },
        }),
      },
      include: {
        document: {
          include: {
            documentType: { select: { name: true } },
            department: { select: { name: true } },
          },
        },
        approver: { select: { id: true, name: true, email: true, role: true } },
      },
      orderBy: { document: { createdAt: 'asc' } },
    });

    const result = {
      count: pendingApprovers.length,
      documents: pendingApprovers.map((approver) => ({
        id: approver.documentId,
        documentName: approver.document.title,
        documentType: approver.document.documentType.name,
        pendingWith: approver.approver.name,
        pendingWithRole: approver.approver.role,
        pendingSince: approver.document.createdAt.toISOString(),
        daysPending: differenceInDays(new Date(), approver.document.createdAt),
        department: approver.document.department?.name || 'No Department',
      })),
    };

    setCached(cacheKey, result);
    res.json(result);
  } catch (error: any) {
    console.error('Error fetching pending documents:', error);
    res.status(500).json({ error: 'Failed to fetch pending documents' });
  }
};

/**
 * GET /api/executive/pending-with-whom
 * Ranked list of people with pending items
 */
export const getPendingWithWhom = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const cacheKey = `pending-with-whom-${req.user!.organizationId || 'none'}`;
    const cached = getCached(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const orgUserIds = await getOrganizationUserIds(req);
    const now = new Date();

    // Get pending task approvals - ONLY for tasks in approval bucket (completed and submitted for approval)
    const taskApprovals = await prisma.taskApprover.findMany({
      where: {
        status: 'pending',
        task: {
          // Only include tasks that are in approval bucket (completed and submitted for approval)
          status: { in: ['pending_approval', 'completed'] },
          ...(orgUserIds.length > 0 && {
            creatorId: { in: orgUserIds },
          }),
        },
      },
      include: {
        task: true,
        approver: { select: { id: true, name: true, email: true, role: true } },
      },
    });

    // Get pending document approvals
    const docApprovals = await prisma.documentApprover.findMany({
      where: {
        status: 'pending',
        ...(orgUserIds.length > 0 && {
          document: {
            createdById: { in: orgUserIds },
          },
        }),
      },
      include: {
        document: true,
        approver: { select: { id: true, name: true, email: true, role: true } },
      },
    });

    // Aggregate by approver
    const byApprover = new Map<string, {
      approver: any;
      taskItems: any[];
      docItems: any[];
    }>();

    taskApprovals.forEach((approval) => {
      // Skip if approver or task is missing
      if (!approval.approver || !approval.task) {
        return;
      }
      const key = approval.approver.id;
      if (!byApprover.has(key)) {
        byApprover.set(key, {
          approver: approval.approver,
          taskItems: [],
          docItems: [],
        });
      }
      byApprover.get(key)!.taskItems.push({
        id: approval.taskId,
        title: approval.task.title,
        pendingSince: approval.task.createdAt,
        daysPending: differenceInDays(now, approval.task.createdAt),
      });
    });

    docApprovals.forEach((approval) => {
      // Skip if approver or document is missing
      if (!approval.approver || !approval.document) {
        return;
      }
      const key = approval.approver.id;
      if (!byApprover.has(key)) {
        byApprover.set(key, {
          approver: approval.approver,
          taskItems: [],
          docItems: [],
        });
      }
      byApprover.get(key)!.docItems.push({
        id: approval.documentId,
        title: approval.document.title,
        pendingSince: approval.document.createdAt,
        daysPending: differenceInDays(now, approval.document.createdAt),
      });
    });

    // Convert to array and calculate metrics
    const result = Array.from(byApprover.values())
      .filter((item) => item.approver && (item.taskItems.length > 0 || item.docItems.length > 0)) // Filter out invalid entries
      .map((item) => {
        const allItems = [...item.taskItems, ...item.docItems];
        const longestPending = allItems.length > 0 
          ? Math.max(...allItems.map((i) => i.daysPending || 0), 0)
          : 0;
        return {
          approverId: item.approver.id,
          name: item.approver.name || 'Unknown',
          role: item.approver.role || 'Unknown',
          email: item.approver.email || '',
          pendingItems: allItems.length,
          longestPending,
          taskCount: item.taskItems.length,
          docCount: item.docItems.length,
          items: allItems,
        };
      })
      .sort((a, b) => b.longestPending - a.longestPending); // Sort by longest pending

    setCached(cacheKey, result);
    res.json({ items: result });
  } catch (error: any) {
    console.error('Error fetching pending with whom:', error);
    res.status(500).json({ error: 'Failed to fetch pending with whom' });
  }
};

/**
 * GET /api/executive/department-health
 * Department SLA health matrix
 */
export const getDepartmentHealth = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const cacheKey = `department-health-${req.user!.organizationId || 'none'}`;
    const cached = getCached(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const taskFilter = await buildOrgTaskFilter(req);
    const slaConfig = await getSlaConfig(req.user!.organizationId);
    const now = new Date();
    const openSlaThreshold = subDays(now, slaConfig.openSlaDays);
    const overdueSlaThreshold = subDays(now, slaConfig.overdueSlaDays);

    // Get all departments
    const departments = await prisma.department.findMany({
      where: {
        ...(req.user!.organizationId && {
          organizationId: req.user!.organizationId,
        }),
      },
      include: {
        _count: {
          select: { tasks: true },
        },
      },
    });

    const healthData = await Promise.all(
      departments.map(async (dept) => {
        const deptTaskFilter = {
          ...taskFilter,
          departmentId: dept.id,
        };

        // Open > 2 days
        const openBeyondSla = await prisma.task.count({
          where: {
            ...deptTaskFilter,
            status: 'open',
            createdAt: { lt: openSlaThreshold },
          },
        });

        // Overdue > 3 days
        const overdueBeyondSla = await prisma.task.count({
          where: {
            ...deptTaskFilter,
            assigneeId: { not: null },
            status: { in: ['open', 'in_progress', 'pending_approval'] },
            OR: [
              { dueDate: { lt: overdueSlaThreshold } },
              { dueDate: null, createdAt: { lt: overdueSlaThreshold } },
            ],
          },
        });

        // Pending approvals
        const pendingApprovals = await prisma.taskApprover.count({
          where: {
            status: 'pending',
            task: {
              departmentId: dept.id,
              ...(Object.keys(taskFilter).length > 0 && taskFilter),
            },
          },
        });

        // Calculate status
        let status: 'good' | 'warning' | 'critical' = 'good';
        if (openBeyondSla > 5 || overdueBeyondSla > 5 || pendingApprovals > 10) {
          status = 'critical';
        } else if (openBeyondSla > 2 || overdueBeyondSla > 2 || pendingApprovals > 5) {
          status = 'warning';
        }

        return {
          id: dept.id,
          name: dept.name,
          openBeyondSla,
          overdueBeyondSla,
          pendingApprovals,
          status,
          statusLabel: status === 'critical' ? 'Critical' : status === 'warning' ? 'Warning' : 'Good',
        };
      })
    );

    // Sort by status severity (critical first)
    const statusOrder = { critical: 0, warning: 1, good: 2 };
    healthData.sort((a, b) => statusOrder[a.status] - statusOrder[b.status]);

    const result = {
      departments: healthData,
      summary: {
        total: healthData.length,
        good: healthData.filter((d) => d.status === 'good').length,
        warning: healthData.filter((d) => d.status === 'warning').length,
        critical: healthData.filter((d) => d.status === 'critical').length,
      },
    };

    setCached(cacheKey, result);
    res.json(result);
  } catch (error: any) {
    console.error('Error fetching department health:', error);
    res.status(500).json({ error: 'Failed to fetch department health' });
  }
};

