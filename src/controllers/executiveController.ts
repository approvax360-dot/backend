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
    // Status thresholds for department health
    criticalOpenThreshold: 5,
    criticalOverdueThreshold: 5,
    criticalPendingThreshold: 10,
    warningOpenThreshold: 2,
    warningOverdueThreshold: 2,
    warningPendingThreshold: 5,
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
        // Status thresholds
        criticalOpenThreshold: settings.sla?.criticalOpenThreshold || defaultSla.criticalOpenThreshold,
        criticalOverdueThreshold: settings.sla?.criticalOverdueThreshold || defaultSla.criticalOverdueThreshold,
        criticalPendingThreshold: settings.sla?.criticalPendingThreshold || defaultSla.criticalPendingThreshold,
        warningOpenThreshold: settings.sla?.warningOpenThreshold || defaultSla.warningOpenThreshold,
        warningOverdueThreshold: settings.sla?.warningOverdueThreshold || defaultSla.warningOverdueThreshold,
        warningPendingThreshold: settings.sla?.warningPendingThreshold || defaultSla.warningPendingThreshold,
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

    // Resubmission count (tasks requiring resubmission in organization)
    // Only count tasks with status 'changes_requested' or 'rejected'
    const resubmissionCount = await prisma.task.count({
      where: {
        ...taskFilter,
        requiresResubmission: true,
        // Only count tasks with status 'changes_requested' or 'rejected'
        status: { in: ['changes_requested', 'rejected'] },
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
      resubmissionCount: resubmissionCount, // Tasks requiring resubmission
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
    const slaThreshold = startOfDay(subDays(new Date(), slaConfig.openSlaDays));

    const tasks = await prisma.task.findMany({
      where: {
        ...taskFilter,
        OR: [
          // Tasks in 'open' status created more than SLA days ago
          {
            status: 'open',
            createdAt: { lt: slaThreshold },
          },
          // Parent tasks that have subtasks in 'pending' status open beyond SLA
          {
            subtasks: {
              some: {
                status: 'pending',
                createdAt: { lt: slaThreshold },
              },
            },
          },
        ],
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
        subtasks: {
          where: {
            status: 'pending',
            createdAt: { lt: slaThreshold },
          },
          select: { createdAt: true },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    // Filter: only include tasks open beyond SLA (or with subtasks that are)
    const now = new Date();
    const filteredTasks = tasks.filter((task) => {
      const taskOpenSince = differenceInDays(now, task.createdAt);
      const taskQualifies = task.status === 'open' && taskOpenSince > slaConfig.openSlaDays;
      const openSubtasks = (task as any).subtasks || [];
      const hasSubtaskOpenBeyondSla = openSubtasks.length > 0;
      return taskQualifies || hasSubtaskOpenBeyondSla;
    });

    const result = {
      count: filteredTasks.length,
      slaDays: slaConfig.openSlaDays,
      tasks: filteredTasks.map((task) => {
        const taskOpenSince = differenceInDays(now, task.createdAt);
        const openSubtasks = (task as any).subtasks || [];
        const oldestSubtaskCreated = openSubtasks.length > 0
          ? openSubtasks.reduce((min: Date, s: { createdAt: Date }) =>
              !min || (s.createdAt && s.createdAt < min) ? s.createdAt : min, null as Date | null)
          : null;
        const subtaskOpenSince = oldestSubtaskCreated ? differenceInDays(now, oldestSubtaskCreated) : 0;
        const openSince = Math.max(taskOpenSince, subtaskOpenSince);
        return {
          id: task.id,
          title: task.title,
          department: task.department?.name || 'No Department',
          currentOwner: task.assignee?.name || task.creator?.name || 'Unassigned',
          openSince,
          createdAt: task.createdAt.toISOString(),
          openSubtaskCount: openSubtasks.length > 0 ? openSubtasks.length : undefined,
        };
      }),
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
    const todayStart = startOfDay(now);
    const slaThreshold = startOfDay(subDays(now, slaConfig.overdueSlaDays));

    const tasks = await prisma.task.findMany({
      where: {
        ...taskFilter,
        OR: [
          // Include tasks explicitly marked as overdue, BUT only if they're overdue by more than 3 days
          {
            status: 'overdue',
            OR: [
              {
                AND: [
                  { dueDate: { not: null } },
                  { dueDate: { lt: slaThreshold } }, // Must be overdue by more than 3 days
                ],
              },
              {
                dueDate: null,
                createdAt: { lt: slaThreshold }, // Created more than 3 days ago
              },
            ],
          },
          // Include tasks past their due date (beyond SLA threshold) with active statuses
          // Exclude 'pending_approval' - those should only appear in Pending Approvals section
          {
            status: { in: ['open', 'in_progress'] },
            OR: [
              {
                AND: [
                  { dueDate: { not: null } },
                  { dueDate: { lt: slaThreshold } },
                ],
              },
              {
                dueDate: null,
                createdAt: { lt: slaThreshold },
              },
            ],
          },
          // Include parent tasks that have subtasks overdue beyond SLA
          {
            subtasks: {
              some: {
                AND: [
                  { dueDate: { not: null } },
                  { dueDate: { lt: slaThreshold } },
                  { status: { not: 'completed' } },
                ],
              },
            },
          },
        ],
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
        subtasks: {
          where: {
            AND: [
              { dueDate: { not: null } },
              { dueDate: { lt: slaThreshold } },
              { status: { not: 'completed' } },
            ],
          },
          select: { dueDate: true },
        },
      },
      orderBy: { dueDate: 'asc' },
    });

    // Additional filter: Only include tasks that are actually overdue by more than 3 days
    // For tasks with overdue subtasks, use the most overdue subtask's due date
    const filteredTasks = tasks.filter((task) => {
      const directDueDate = task.dueDate || task.createdAt;
      const directOverdueBy = differenceInDays(now, directDueDate);
      const hasDirectOverdue = directOverdueBy > slaConfig.overdueSlaDays;

      const overdueSubtasks = (task as any).subtasks || [];
      const worstSubtaskDue = overdueSubtasks.length > 0
        ? overdueSubtasks.reduce((min: Date | null, s: { dueDate: Date }) =>
            !min || (s.dueDate && s.dueDate < min) ? s.dueDate : min, null)
        : null;
      const subtaskOverdueBy = worstSubtaskDue ? differenceInDays(now, worstSubtaskDue) : 0;
      const hasSubtaskOverdue = subtaskOverdueBy > slaConfig.overdueSlaDays;

      return hasDirectOverdue || hasSubtaskOverdue;
    });

    const result = {
      count: filteredTasks.length,
      slaDays: slaConfig.overdueSlaDays,
      tasks: filteredTasks.map((task) => {
        const directDueDate = task.dueDate || task.createdAt;
        const directOverdueBy = differenceInDays(now, directDueDate);
        const overdueSubtasks = (task as any).subtasks || [];
        const worstSubtaskDue = overdueSubtasks.length > 0
          ? overdueSubtasks.reduce((min: Date | null, s: { dueDate: Date }) =>
              !min || (s.dueDate && s.dueDate < min) ? s.dueDate : min, null)
          : null;
        const subtaskOverdueBy = worstSubtaskDue ? differenceInDays(now, worstSubtaskDue) : 0;
        // Use worst of task overdue or subtask overdue for display
        const overdueBy = Math.max(directOverdueBy, subtaskOverdueBy);
        const effectiveDueDate = overdueBy === subtaskOverdueBy && worstSubtaskDue ? worstSubtaskDue : directDueDate;
        const displayDueDate = task.dueDate ?? worstSubtaskDue;
        return {
          id: task.id,
          title: task.title,
          assignedTo: task.assignee?.name || 'Unassigned',
          dueDate: displayDueDate ? new Date(displayDueDate).toISOString() : null,
          overdueBy,
          severity: overdueBy > 5 ? 'critical' : overdueBy > 3 ? 'high' : 'medium',
          department: task.department?.name || 'No Department',
          status: task.status,
          overdueSubtaskCount: overdueSubtasks.length > 0 ? overdueSubtasks.length : undefined,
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
          task: {
          // Only count tasks that are actually submitted for approval
          status: { in: ['pending_approval', 'completed'] },
          ...(orgUserIds.length > 0 && {
            creatorId: { in: orgUserIds },
        }),
        },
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

    // Filter out approvers with null/deleted users
    const validApprovers = pendingApprovers.filter((approver) => approver.approver !== null);
    
    const result = {
      count: validApprovers.length,
      documents: validApprovers.map((approver) => ({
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
    const isSuperAdmin = req.user?.isSuperAdmin || false;

    // Get pending task approvals - ONLY for tasks in approval bucket (completed and submitted for approval)
    // Super admins see all pending approvals, others see only their organization's
    const taskApprovals = await prisma.taskApprover.findMany({
      where: {
        status: 'pending',
        task: {
          // Only include tasks that are in approval bucket (completed and submitted for approval)
          status: { in: ['pending_approval', 'completed'] },
          // Only filter by organization if not super admin and orgUserIds exist
          ...(!isSuperAdmin && orgUserIds.length > 0 && {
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
    // Super admins see all pending approvals, others see only their organization's
    const docApprovals = await prisma.documentApprover.findMany({
      where: {
        status: 'pending',
        // Only filter by organization if not super admin and orgUserIds exist
        ...(!isSuperAdmin && orgUserIds.length > 0 && {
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
    const isSuperAdmin = req.user?.isSuperAdmin || false;
    
    // Use startOfDay for accurate date-only comparisons (ignores time component)
    // This ensures consistent comparisons regardless of time of day
    const openSlaThreshold = startOfDay(subDays(now, slaConfig.openSlaDays));
    const overdueSlaThreshold = startOfDay(subDays(now, slaConfig.overdueSlaDays));

    // Configurable status thresholds (can be overridden by organization settings)
    const statusThresholds = {
      critical: {
        openBeyondSla: slaConfig.criticalOpenThreshold || 5,
        overdueBeyondSla: slaConfig.criticalOverdueThreshold || 5,
        pendingApprovals: slaConfig.criticalPendingThreshold || 10,
      },
      warning: {
        openBeyondSla: slaConfig.warningOpenThreshold || 2,
        overdueBeyondSla: slaConfig.warningOverdueThreshold || 2,
        pendingApprovals: slaConfig.warningPendingThreshold || 5,
      },
    };

    // Get all departments
    // Super admins see all departments, others see only their organization's
    const departments = await prisma.department.findMany({
      where: {
        // Only filter by organization if not super admin
        ...(!isSuperAdmin && req.user!.organizationId && {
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

        // Get total tasks for this department (for percentage calculations)
        const totalTasks = await prisma.task.count({
          where: deptTaskFilter,
        });

        // Open tasks beyond SLA (created before threshold date)
        const openBeyondSla = await prisma.task.count({
          where: {
            ...deptTaskFilter,
            status: 'open',
            createdAt: { lt: openSlaThreshold },
          },
        });

        // Overdue tasks beyond SLA (due date or creation date before threshold)
        // First, get tasks that match the criteria
        const overdueTasks = await prisma.task.findMany({
          where: {
            ...deptTaskFilter,
            OR: [
              // Include tasks explicitly marked as overdue, BUT only if they're overdue by more than 3 days
              {
                status: 'overdue',
                OR: [
                  {
                    AND: [
                      { dueDate: { not: null } },
                      { dueDate: { lt: overdueSlaThreshold } }, // Must be overdue by more than 3 days
                    ],
                  },
                  {
                    dueDate: null,
                    createdAt: { lt: overdueSlaThreshold }, // Created more than 3 days ago
                  },
                ],
              },
              // Include tasks past their due date (beyond SLA threshold) with active statuses
              // Exclude 'pending_approval' - those should only appear in Pending Approvals section
              {
                status: { in: ['open', 'in_progress'] },
                OR: [
                  {
                    AND: [
                      { dueDate: { not: null } },
                      { dueDate: { lt: overdueSlaThreshold } },
                    ],
                  },
                  {
                    dueDate: null,
                    createdAt: { lt: overdueSlaThreshold },
                  },
                ],
              },
            ],
          },
          select: {
            id: true,
            dueDate: true,
            createdAt: true,
          },
        });

        // Filter to only include tasks overdue by MORE than 3 days
        const overdueBeyondSla = overdueTasks.filter((task) => {
          const dueDate = task.dueDate || task.createdAt;
          const overdueBy = differenceInDays(now, dueDate);
          return overdueBy > slaConfig.overdueSlaDays;
        }).length;

        // Pending approvals - only count tasks actually submitted for approval
        const pendingApprovals = await prisma.taskApprover.count({
          where: {
            status: 'pending',
            task: {
              departmentId: dept.id,
              // Only count tasks that are actually submitted for approval
              status: { in: ['pending_approval', 'completed'] },
              ...taskFilter, // Always apply, even if empty object
            },
          },
        });

        // Calculate percentages for better insights
        const openBeyondSlaPercent = totalTasks > 0 
          ? Math.round((openBeyondSla / totalTasks) * 100) 
          : 0;
        const overdueBeyondSlaPercent = totalTasks > 0 
          ? Math.round((overdueBeyondSla / totalTasks) * 100) 
          : 0;

        // Calculate status using configurable thresholds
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

    // Sort by status severity (critical first), then by total issues
    const statusOrder = { critical: 0, warning: 1, good: 2 };
    healthData.sort((a, b) => {
      const statusDiff = statusOrder[a.status] - statusOrder[b.status];
      if (statusDiff !== 0) return statusDiff;
      // If same status, sort by total issues (open + overdue + pending)
      const aTotal = a.openBeyondSla + a.overdueBeyondSla + a.pendingApprovals;
      const bTotal = b.openBeyondSla + b.overdueBeyondSla + b.pendingApprovals;
      return bTotal - aTotal;
    });

    const result = {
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

    setCached(cacheKey, result);
    res.json(result);
  } catch (error: any) {
    console.error('Error fetching department health:', error);
    res.status(500).json({ error: 'Failed to fetch department health' });
  }
};

/**
 * GET /api/executive/department/:departmentId/pending-approvals
 * Get actual pending approval items for a department
 */
export const getDepartmentPendingApprovals = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { departmentId } = req.params;
    const taskFilter = await buildOrgTaskFilter(req);

    const pendingApprovals = await prisma.taskApprover.findMany({
      where: {
        status: 'pending',
        task: {
          departmentId: departmentId,
          // Only count tasks that are actually submitted for approval
          status: { in: ['pending_approval', 'completed'] },
          ...taskFilter,
        },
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

    const result = pendingApprovals.map((approver) => ({
      id: approver.id,
      taskId: approver.taskId,
      taskTitle: approver.task.title,
      taskStatus: approver.task.status,
      department: approver.task.department?.name || 'No Department',
      creator: approver.task.creator.name,
      assignee: approver.task.assignee?.name || 'Unassigned',
      pendingWith: approver.approver.name,
      pendingWithRole: approver.approver.role,
      pendingSince: approver.task.createdAt,
      daysPending: differenceInDays(new Date(), approver.task.createdAt),
      levelOrder: approver.levelOrder,
    }));

    res.json({ items: result, count: result.length });
  } catch (error: any) {
    console.error('Error fetching department pending approvals:', error);
    res.status(500).json({ error: 'Failed to fetch department pending approvals' });
  }
};

/**
 * GET /api/executive/department/:departmentId/open-beyond-sla
 * Get tasks open beyond SLA for a department
 */
export const getDepartmentOpenBeyondSla = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { departmentId } = req.params;
    const taskFilter = await buildOrgTaskFilter(req);
    const slaConfig = await getSlaConfig(req.user!.organizationId);
    const openSlaThreshold = startOfDay(subDays(new Date(), slaConfig.openSlaDays));

    const tasks = await prisma.task.findMany({
      where: {
        ...taskFilter,
        departmentId: departmentId,
        OR: [
          { status: 'open', createdAt: { lt: openSlaThreshold } },
          {
            subtasks: {
              some: {
                status: 'pending',
                createdAt: { lt: openSlaThreshold },
              },
            },
          },
        ],
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
        subtasks: {
          where: {
            status: 'pending',
            createdAt: { lt: openSlaThreshold },
          },
          select: { createdAt: true },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    const now = new Date();
    const filteredTasks = tasks.filter((task) => {
      const taskOpenSince = differenceInDays(now, task.createdAt);
      const taskQualifies = task.status === 'open' && taskOpenSince > slaConfig.openSlaDays;
      const hasSubtaskOpenBeyondSla = ((task as any).subtasks || []).length > 0;
      return taskQualifies || hasSubtaskOpenBeyondSla;
    });

    const result = filteredTasks.map((task) => {
      const taskOpenSince = differenceInDays(now, task.createdAt);
      const openSubtasks = (task as any).subtasks || [];
      const oldestSubtaskCreated = openSubtasks.length > 0
        ? openSubtasks.reduce((min: Date | null, s: { createdAt: Date }) =>
            !min || (s.createdAt && s.createdAt < min) ? s.createdAt : min, null)
        : null;
      const subtaskOpenSince = oldestSubtaskCreated ? differenceInDays(now, oldestSubtaskCreated) : 0;
      const openSince = Math.max(taskOpenSince, subtaskOpenSince);
      return {
        id: task.id,
        title: task.title,
        department: task.department?.name || 'No Department',
        currentOwner: task.assignee?.name || task.creator?.name || 'Unassigned',
        openSince,
        createdAt: task.createdAt.toISOString(),
        status: task.status,
        openSubtaskCount: openSubtasks.length > 0 ? openSubtasks.length : undefined,
      };
    });

    res.json({ items: result, count: result.length });
  } catch (error: any) {
    console.error('Error fetching department open beyond SLA:', error);
    res.status(500).json({ error: 'Failed to fetch department open beyond SLA tasks' });
  }
};

/**
 * GET /api/executive/department/:departmentId/overdue
 * Get overdue tasks for a department
 */
export const getDepartmentOverdue = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { departmentId } = req.params;
    const taskFilter = await buildOrgTaskFilter(req);
    const slaConfig = await getSlaConfig(req.user!.organizationId);
    const now = new Date();
    const overdueSlaThreshold = startOfDay(subDays(now, slaConfig.overdueSlaDays));

    const tasks = await prisma.task.findMany({
      where: {
        ...taskFilter,
        departmentId: departmentId,
        OR: [
          // Include tasks explicitly marked as overdue, BUT only if they're overdue by more than 3 days
          {
            status: 'overdue',
            OR: [
              {
                AND: [
                  { dueDate: { not: null } },
                  { dueDate: { lt: overdueSlaThreshold } },
                ],
              },
              {
                dueDate: null,
                createdAt: { lt: overdueSlaThreshold },
              },
            ],
          },
          // Include tasks past their due date (beyond SLA threshold) with active statuses
          {
            status: { in: ['open', 'in_progress'] },
            OR: [
              {
                AND: [
                  { dueDate: { not: null } },
                  { dueDate: { lt: overdueSlaThreshold } },
                ],
              },
              {
                dueDate: null,
                createdAt: { lt: overdueSlaThreshold },
              },
            ],
          },
          // Include parent tasks that have subtasks overdue beyond SLA
          {
            subtasks: {
              some: {
                AND: [
                  { dueDate: { not: null } },
                  { dueDate: { lt: overdueSlaThreshold } },
                  { status: { not: 'completed' } },
                ],
              },
            },
          },
        ],
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
        subtasks: {
          where: {
            AND: [
              { dueDate: { not: null } },
              { dueDate: { lt: overdueSlaThreshold } },
              { status: { not: 'completed' } },
            ],
          },
          select: { dueDate: true },
        },
      },
      orderBy: { dueDate: 'asc' },
    });

    const filteredTasks = tasks.filter((task) => {
      const directDueDate = task.dueDate || task.createdAt;
      const directOverdueBy = differenceInDays(now, directDueDate);
      const overdueSubtasks = (task as any).subtasks || [];
      const worstSubtaskDue = overdueSubtasks.length > 0
        ? overdueSubtasks.reduce((min: Date | null, s: { dueDate: Date }) =>
            !min || (s.dueDate && s.dueDate < min) ? s.dueDate : min, null)
        : null;
      const subtaskOverdueBy = worstSubtaskDue ? differenceInDays(now, worstSubtaskDue) : 0;
      return directOverdueBy > slaConfig.overdueSlaDays || subtaskOverdueBy > slaConfig.overdueSlaDays;
    });

    const result = filteredTasks.map((task) => {
      const directDueDate = task.dueDate || task.createdAt;
      const directOverdueBy = differenceInDays(now, directDueDate);
      const overdueSubtasks = (task as any).subtasks || [];
      const worstSubtaskDue = overdueSubtasks.length > 0
        ? overdueSubtasks.reduce((min: Date | null, s: { dueDate: Date }) =>
            !min || (s.dueDate && s.dueDate < min) ? s.dueDate : min, null)
        : null;
      const subtaskOverdueBy = worstSubtaskDue ? differenceInDays(now, worstSubtaskDue) : 0;
      const overdueBy = Math.max(directOverdueBy, subtaskOverdueBy);
      const displayDueDate = task.dueDate ?? worstSubtaskDue;
      return {
        id: task.id,
        title: task.title,
        assignedTo: task.assignee?.name || 'Unassigned',
        dueDate: displayDueDate ? new Date(displayDueDate).toISOString() : null,
        overdueBy,
        severity: overdueBy > 5 ? 'critical' : overdueBy > 3 ? 'high' : 'medium',
        department: task.department?.name || 'No Department',
        status: task.status,
        overdueSubtaskCount: overdueSubtasks.length > 0 ? overdueSubtasks.length : undefined,
      };
    });

    res.json({ items: result, count: result.length });
  } catch (error: any) {
    console.error('Error fetching department overdue tasks:', error);
    res.status(500).json({ error: 'Failed to fetch department overdue tasks' });
  }
};

/**
 * GET /api/executive/resubmission
 * Get all tasks requiring resubmission in the organization
 */
export const getResubmissionTasks = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const cacheKey = `resubmission-${req.user!.organizationId || 'none'}`;
    const cached = getCached(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const taskFilter = await buildOrgTaskFilter(req);
    const now = new Date();

    // Get all tasks requiring resubmission in the organization
    // Only show tasks with status 'changes_requested' or 'rejected'
    const tasks = await prisma.task.findMany({
      where: {
        ...taskFilter,
        requiresResubmission: true,
        // Only show tasks with status 'changes_requested' or 'rejected'
        status: { in: ['changes_requested', 'rejected'] },
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });

    const result = {
      count: tasks.length,
      items: tasks.map((task) => ({
        id: task.id,
        taskId: task.id,
        title: task.title,
        status: task.status,
        department: task.department?.name || 'No Department',
        assignedTo: task.assignee?.name || 'Unassigned',
        assignedToEmail: task.assignee?.email || null,
        createdBy: task.creator?.name || 'Unknown',
        createdAt: task.createdAt.toISOString(),
        updatedAt: task.updatedAt.toISOString(),
        dueDate: task.dueDate?.toISOString() || null,
        rejectionReason: task.rejectionReason || null,
      })),
    };

    setCached(cacheKey, result);
    res.json(result);
  } catch (error: any) {
    console.error('Error fetching resubmission tasks:', error);
    res.status(500).json({ error: 'Failed to fetch resubmission tasks' });
  }
};

/**
 * GET /api/executive/unacknowledged-reminders
 * Get tasks with unacknowledged reminders
 */
export const getUnacknowledgedReminders = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const cacheKey = `unacknowledged-reminders-${req.user!.organizationId || 'none'}`;
    const cached = getCached(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const taskFilter = await buildOrgTaskFilter(req);
    
    // Find tasks where reminder was sent but not acknowledged
    const tasks = await prisma.task.findMany({
      where: {
        ...taskFilter,
        lastReminderSentAt: { not: null },
        reminderAcknowledgedAt: null,
        status: { notIn: ['completed', 'approved'] },
        assigneeId: { not: null },
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
      },
      orderBy: { lastReminderSentAt: 'desc' },
    });

    // Calculate max days since reminder (oldest unacknowledged reminder)
    let maxDaysSince = 0;
    if (tasks.length > 0) {
      const now = new Date();
      const daysSinceList = tasks
        .map(task => task.lastReminderSentAt ? differenceInDays(now, task.lastReminderSentAt) : 0)
        .filter(days => days > 0);
      maxDaysSince = daysSinceList.length > 0 ? Math.max(...daysSinceList) : 0;
    }

    const result = {
      count: tasks.length,
      maxDaysSince,
      items: tasks.map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
        department: task.department?.name || 'No Department',
        assignedTo: task.assignee?.name || 'Unassigned',
        assigneeId: task.assigneeId,
        reminderSentAt: task.lastReminderSentAt?.toISOString() || null,
        daysSinceReminder: task.lastReminderSentAt 
          ? differenceInDays(new Date(), task.lastReminderSentAt)
          : 0,
        reminderCount: task.reminderCount || 0,
      })),
    };

    setCached(cacheKey, result);
    res.json(result);
  } catch (error: any) {
    console.error('Error fetching unacknowledged reminders:', error);
    res.status(500).json({ error: 'Failed to fetch unacknowledged reminders' });
  }
};

/**
 * GET /api/executive/tasks-not-touched
 * Get tasks not touched (no user activity) for more than 7 days
 */
export const getTasksNotTouched = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const cacheKey = `tasks-not-touched-${req.user!.organizationId || 'none'}`;
    const cached = getCached(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const taskFilter = await buildOrgTaskFilter(req);
    const oneWeekAgo = subDays(new Date(), 7);
    
    // Get all active tasks with assignees, created more than 7 days ago
    const allTasks = await prisma.task.findMany({
      where: {
        ...taskFilter,
        status: { notIn: ['completed', 'approved'] },
        assigneeId: { not: null },
        createdAt: { lt: oneWeekAgo }, // Exclude tasks created less than 7 days ago
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
      },
    });

    // Get all task IDs
    const taskIds = allTasks.map(t => t.id);

    // ✅ FIX: Get most recent activity from MULTIPLE sources
    // 1. TaskActivity (field changes, status changes, etc.)
    // 2. Comments (user comments)
    // 3. Attachments (file uploads)
    // 4. Subtask activity (subtask updates)
    // 5. Reminder acknowledgments
    const lastActivityMap = new Map<string, Date>();
    
    if (taskIds.length > 0) {
      // 1. Get TaskActivity
      const taskActivities = await prisma.taskActivity.findMany({
        where: {
          taskId: { in: taskIds },
        },
        select: {
          taskId: true,
          createdAt: true,
        },
        orderBy: {
          createdAt: 'desc',
        },
      });

      // 2. Get Comments
      const comments = await prisma.comment.findMany({
        where: {
          taskId: { in: taskIds },
        },
        select: {
          taskId: true,
          createdAt: true,
        },
        orderBy: {
          createdAt: 'desc',
        },
      });

      // 3. Get Attachments
      const attachments = await prisma.attachment.findMany({
        where: {
          taskId: { in: taskIds },
        },
        select: {
          taskId: true,
          createdAt: true,
        },
        orderBy: {
          createdAt: 'desc',
        },
      });

      // 4. Get Subtask Activity (check if any subtask was updated recently)
      const subtasks = await prisma.subtask.findMany({
        where: {
          parentTaskId: { in: taskIds },
        },
        select: {
          parentTaskId: true,
          updatedAt: true,
        },
        orderBy: {
          updatedAt: 'desc',
        },
      });

      // 5. Get Reminder Acknowledgments
      const reminderAcks = await prisma.reminderAcknowledgment.findMany({
        where: {
          taskId: { in: taskIds },
        },
        select: {
          taskId: true,
          acknowledgedAt: true,
        },
        orderBy: {
          acknowledgedAt: 'desc',
        },
      });

      // Combine all activity sources and keep the most recent date per task
      const allActivities = [
        ...taskActivities.map(a => ({ taskId: a.taskId, date: a.createdAt })),
        ...comments.map(c => ({ taskId: c.taskId, date: c.createdAt })),
        ...attachments.map(a => ({ taskId: a.taskId, date: a.createdAt })),
        ...subtasks.map(s => ({ taskId: s.parentTaskId!, date: s.updatedAt })),
        ...reminderAcks.map(r => ({ taskId: r.taskId, date: r.acknowledgedAt })),
      ];

      // Group by taskId and keep only the most recent activity per task
      for (const activity of allActivities) {
        const existing = lastActivityMap.get(activity.taskId);
        if (!existing || activity.date > existing) {
          lastActivityMap.set(activity.taskId, activity.date);
        }
      }
    }

    // Filter tasks that haven't been touched in 7+ days
    const tasksNotTouched: any[] = [];
    const now = new Date();
    
    for (const task of allTasks) {
      // ✅ FIX: Only use user activity, don't fall back to updatedAt
      // (updatedAt can be changed by system processes)
      const lastActivityDate = lastActivityMap.get(task.id);
      
      // ✅ FIX: If no user activity at all, use createdAt as baseline
      // But only include if task was created more than 7 days ago
      const lastTouchDate = lastActivityDate || task.createdAt;
      const daysSinceTouch = differenceInDays(now, lastTouchDate);

      // ✅ FIX: Use strict comparison - must be >= 7 days (not just > 7)
      // Also ensure the last touch date is actually before oneWeekAgo
      if (daysSinceTouch >= 7 && lastTouchDate < oneWeekAgo) {
        tasksNotTouched.push({
          id: task.id,
          title: task.title,
          status: task.status,
          department: task.department?.name || 'No Department',
          assignedTo: task.assignee?.name || 'Unassigned',
          assigneeId: task.assigneeId,
          lastTouchDate: lastTouchDate.toISOString(),
          daysSinceTouch,
          hasUserActivity: !!lastActivityDate,
        });
      }
    }

    // Sort by days since touch (oldest first)
    tasksNotTouched.sort((a, b) => b.daysSinceTouch - a.daysSinceTouch);

    const result = {
      count: tasksNotTouched.length,
      items: tasksNotTouched,
    };

    setCached(cacheKey, result);
    res.json(result);
  } catch (error: any) {
    console.error('Error fetching tasks not touched:', error);
    res.status(500).json({ error: 'Failed to fetch tasks not touched' });
  }
};

