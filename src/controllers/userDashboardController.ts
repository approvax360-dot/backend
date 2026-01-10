import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { subDays, startOfDay, endOfDay, differenceInDays, differenceInHours } from 'date-fns';

// Helper to build user-specific task filter
const buildUserTaskFilter = (userId: string) => ({
  OR: [
    { assigneeId: userId },
    { creatorId: userId },
  ],
});

/**
 * GET /api/user-dashboard/sla-summary
 * Get SLA summary for current user's tasks
 */
export const getUserSlaSummary = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    console.log('[UserDashboard] Fetching SLA summary for userId:', userId);
    const today = startOfDay(new Date());
    const todayEnd = endOfDay(new Date());
    
    // Get tasks touched today (created, approved, completed)
    const [createdToday, approvedToday, completedToday, totalTasks] = await Promise.all([
      prisma.task.count({
        where: {
          AND: [
            {
              OR: [
                { assigneeId: userId },
                { creatorId: userId },
              ],
            },
            {
              createdAt: { gte: today, lte: todayEnd },
            },
          ],
        },
      }),
      prisma.task.count({
        where: {
          AND: [
            {
              OR: [
                { assigneeId: userId },
                { creatorId: userId },
              ],
            },
            {
              status: 'approved',
              updatedAt: { gte: today, lte: todayEnd },
            },
          ],
        },
      }),
      prisma.task.count({
        where: {
          AND: [
            {
              OR: [
                { assigneeId: userId },
                { creatorId: userId },
              ],
            },
            {
              status: 'completed',
              updatedAt: { gte: today, lte: todayEnd },
            },
          ],
        },
      }),
      prisma.task.count({
        where: {
          OR: [
            { assigneeId: userId },
            { creatorId: userId },
          ],
          status: { notIn: ['completed', 'approved'] },
        },
      }),
    ]);

    console.log('[UserDashboard] Counts:', { createdToday, approvedToday, completedToday, totalTasks });

    // Calculate average approval turnaround for user's tasks (as approver)
    // Note: TaskApprover doesn't have createdAt/updatedAt, only actionAt
    const approvals = await prisma.taskApprover.findMany({
      where: {
        approverUserId: userId,
        status: 'approved',
        actionAt: { not: null, gte: subDays(new Date(), 30) },
      },
      include: {
        task: {
          select: {
            createdAt: true,
          },
        },
      },
    });

    const validApprovals = approvals.filter(a => a.actionAt && a.task.createdAt);
    const avgApprovalTurnaround = validApprovals.length > 0
      ? validApprovals.reduce((sum, a) => {
          const hours = differenceInHours(a.actionAt!, a.task.createdAt);
          return sum + hours;
        }, 0) / validApprovals.length
      : 0;

    // Get resubmission count for user's tasks
    const resubmissionCount = await prisma.task.count({
      where: {
        OR: [
          { assigneeId: userId },
          { creatorId: userId },
        ],
        requiresResubmission: true,
        status: { in: ['changes_requested', 'rejected'] },
      },
    });

    // Determine system health based on user's metrics
    let systemHealth = 'good';
    if (totalTasks > 20) systemHealth = 'warning';
    if (totalTasks > 50) systemHealth = 'critical';

    res.json({
      systemHealth,
      currentTime: new Date().toISOString(),
      tasksTouchedToday: {
        created: createdToday,
        approved: approvedToday,
        completed: completedToday,
        total: createdToday + approvedToday + completedToday,
      },
      avgApprovalTurnaround: Math.round(avgApprovalTurnaround * 10) / 10,
      resubmissionCount,
    });
  } catch (error: any) {
    console.error('Error fetching user SLA summary:', error);
    console.error('Error stack:', error.stack);
    console.error('Error details:', JSON.stringify(error, Object.getOwnPropertyNames(error), 2));
    res.status(500).json({ error: 'Failed to fetch user SLA summary', details: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

/**
 * GET /api/user-dashboard/open-beyond-sla
 * Get user's tasks open beyond SLA
 */
export const getUserOpenBeyondSla = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    console.log('[UserDashboard] Fetching open beyond SLA for userId:', userId);
    const slaThreshold = subDays(new Date(), 2); // Default 2 days

    const tasks = await prisma.task.findMany({
      where: {
        AND: [
          {
            OR: [
              { assigneeId: userId },
              { creatorId: userId },
            ],
          },
          {
            status: 'open',
            createdAt: { lt: slaThreshold },
          },
        ],
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    console.log('[UserDashboard] Open beyond SLA tasks found:', tasks.length);

    res.json({
      count: tasks.length,
      slaDays: 2,
      tasks: tasks.map((task) => ({
        id: task.id,
        title: task.title,
        department: task.department?.name || 'No Department',
        currentOwner: task.assignee?.name || task.creator.name,
        openSince: differenceInDays(new Date(), task.createdAt),
        createdAt: task.createdAt.toISOString(),
      })),
    });
  } catch (error: any) {
    console.error('Error fetching user open beyond SLA:', error);
    res.status(500).json({ error: 'Failed to fetch user open beyond SLA' });
  }
};

/**
 * GET /api/user-dashboard/overdue
 * Get user's overdue tasks
 */
export const getUserOverdue = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    console.log('[UserDashboard] Fetching overdue tasks for userId:', userId);
    const now = new Date();
    const slaThreshold = startOfDay(subDays(now, 3));

    const tasks = await prisma.task.findMany({
      where: {
        AND: [
          {
            OR: [
              { assigneeId: userId },
              { creatorId: userId },
            ],
          },
          {
            OR: [
              {
                status: 'overdue',
                OR: [
                  { dueDate: { not: null, lt: slaThreshold } },
                  { dueDate: null, createdAt: { lt: slaThreshold } },
                ],
              },
              {
                status: { in: ['open', 'in_progress', 'pending_approval'] },
                OR: [
                  { dueDate: { not: null, lt: slaThreshold } },
                  { dueDate: null, createdAt: { lt: slaThreshold } },
                ],
              },
            ],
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

    const filteredTasks = tasks.filter((task) => {
      const dueDate = task.dueDate || task.createdAt;
      const overdueBy = differenceInDays(now, dueDate);
      return overdueBy > 3;
    });

    console.log('[UserDashboard] Overdue tasks found:', filteredTasks.length);

    res.json({
      count: filteredTasks.length,
      slaDays: 3,
      tasks: filteredTasks.map((task) => {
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
          status: task.status,
        };
      }),
    });
  } catch (error: any) {
    console.error('Error fetching user overdue tasks:', error);
    res.status(500).json({ error: 'Failed to fetch user overdue tasks' });
  }
};

/**
 * GET /api/user-dashboard/pending-approvals
 * Get tasks pending approval by current user
 */
export const getUserPendingApprovals = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    console.log('[UserDashboard] Fetching pending approvals for userId:', userId);
    const now = new Date();
    
    const approvals = await prisma.taskApprover.findMany({
      where: {
        AND: [
          {
            approverUserId: userId,
            status: 'pending',
          },
          {
            task: {
              status: { in: ['pending_approval', 'completed'] },
            },
          },
        ],
      },
      include: {
        task: {
          include: {
            creator: { select: { id: true, name: true, email: true } },
            assignee: { select: { id: true, name: true, email: true } },
          },
        },
      },
    });

    // Sort by task creation date (oldest first) in memory
    approvals.sort((a, b) => {
      if (!a.task || !b.task) return 0;
      return a.task.createdAt.getTime() - b.task.createdAt.getTime();
    });

    const breakdown = {
      lessThan1Day: 0,
      oneToThreeDays: 0,
      moreThan3Days: 0,
    };

    approvals.forEach((approval) => {
      if (!approval.task) return;
      // Use task creation date as the pending since date
      const pendingSince = approval.task.createdAt;
      const daysPending = differenceInDays(now, pendingSince);
      if (daysPending < 1) breakdown.lessThan1Day++;
      else if (daysPending <= 3) breakdown.oneToThreeDays++;
      else breakdown.moreThan3Days++;
    });

    console.log('[UserDashboard] Pending approvals found:', approvals.length);

    // Filter out any approvals with missing tasks
    const validApprovals = approvals.filter(a => a.task);

    res.json({
      total: validApprovals.length,
      breakdown,
      pendingWithWhom: [{
        approverId: userId,
        approverName: req.user!.name || 'You',
        approverRole: req.user!.role || 'User',
        pendingCount: validApprovals.length,
        longestPending: validApprovals.length > 0
          ? differenceInDays(now, validApprovals[0].task.createdAt)
          : 0,
      }],
      items: validApprovals.map((a) => ({
        id: a.task.id,
        title: a.task.title,
        createdAt: a.task.createdAt.toISOString(),
        daysPending: differenceInDays(now, a.task.createdAt),
      })),
    });
  } catch (error: any) {
    console.error('Error fetching user pending approvals:', error);
    console.error('Error stack:', error.stack);
    console.error('Error details:', JSON.stringify(error, Object.getOwnPropertyNames(error), 2));
    res.status(500).json({ error: 'Failed to fetch user pending approvals', details: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

/**
 * GET /api/user-dashboard/pending-docs
 * Get documents pending approval by current user
 */
export const getUserPendingDocs = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    console.log('[UserDashboard] Fetching pending documents for userId:', userId);
    const now = new Date();
    
    const docApprovals = await prisma.documentApprover.findMany({
      where: {
        AND: [
          {
            approverUserId: userId,
            status: 'pending',
          },
          {
            document: {
              status: { in: ['submitted', 'changes_requested'] },
            },
          },
        ],
      },
      include: {
        document: {
          include: {
            createdBy: { select: { id: true, name: true, email: true } },
          },
        },
      },
    });

    // Sort by document creation date (oldest first) in memory
    docApprovals.sort((a, b) => {
      if (!a.document || !b.document) return 0;
      return a.document.createdAt.getTime() - b.document.createdAt.getTime();
    });

    // Filter out any approvals with missing documents or missing createdAt
    const validDocApprovals = docApprovals.filter(a => a.document && a.document.createdAt);

    console.log('[UserDashboard] Pending documents found:', validDocApprovals.length);

    res.json({
      count: validDocApprovals.length,
      documents: validDocApprovals.map((approval) => ({
        id: approval.document.id,
        documentName: approval.document.title,
        pendingWith: req.user!.name || 'You',
        pendingWithRole: req.user!.role || 'User',
        daysPending: differenceInDays(now, approval.document.createdAt),
        createdAt: approval.document.createdAt.toISOString(),
      })),
    });
  } catch (error: any) {
    console.error('Error fetching user pending documents:', error);
    console.error('Error stack:', error.stack);
    console.error('Error details:', JSON.stringify(error, Object.getOwnPropertyNames(error), 2));
    res.status(500).json({ error: 'Failed to fetch user pending documents', details: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

/**
 * GET /api/user-dashboard/resubmission
 * Get user's tasks in resubmission
 */
export const getUserResubmissionTasks = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    console.log('[UserDashboard] Fetching resubmission tasks for userId:', userId);

    const tasks = await prisma.task.findMany({
      where: {
        AND: [
          {
            OR: [
              { assigneeId: userId },
              { creatorId: userId },
            ],
          },
          {
            requiresResubmission: true,
            status: { in: ['changes_requested', 'rejected'] },
          },
        ],
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });

    console.log('[UserDashboard] Resubmission tasks found:', tasks.length);

    res.json({
      items: tasks.map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
        department: task.department?.name || 'No Department',
        updatedAt: task.updatedAt.toISOString(),
      })),
    });
  } catch (error: any) {
    console.error('Error fetching user resubmission tasks:', error);
    res.status(500).json({ error: 'Failed to fetch user resubmission tasks' });
  }
};

/**
 * GET /api/user-dashboard/unacknowledged-reminders
 * Get user's unacknowledged reminders
 */
export const getUserUnacknowledgedReminders = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    console.log('[UserDashboard] Fetching unacknowledged reminders for userId:', userId);
    const now = new Date();

    const tasks = await prisma.task.findMany({
      where: {
        AND: [
          {
            OR: [
              { assigneeId: userId },
              { creatorId: userId },
            ],
          },
          {
            reminderType: { not: 'none' },
            lastReminderSentAt: { not: null },
            reminderAcknowledgedAt: null,
          },
        ],
      },
      include: {
        assignee: { select: { id: true, name: true, email: true } },
      },
      orderBy: { lastReminderSentAt: 'asc' },
    });

    let maxDaysSince = 0;
    const items = tasks.map((task) => {
      if (!task.lastReminderSentAt)       return null;
      const daysSince = differenceInDays(now, task.lastReminderSentAt);
      if (daysSince > maxDaysSince) maxDaysSince = daysSince;
      
      return {
        id: task.id,
        title: task.title,
        assigneeName: task.assignee?.name || 'Unassigned',
        reminderType: task.reminderType,
        lastReminderSentAt: task.lastReminderSentAt.toISOString(),
        daysSince,
      };
    }).filter(Boolean);

    console.log('[UserDashboard] Unacknowledged reminders found:', items.length);

    res.json({
      items,
      maxDaysSince,
    });
  } catch (error: any) {
    console.error('Error fetching user unacknowledged reminders:', error);
    res.status(500).json({ error: 'Failed to fetch user unacknowledged reminders' });
  }
};

/**
 * GET /api/user-dashboard/tasks-not-touched
 * Get user's tasks not touched for more than a week
 */
export const getUserTasksNotTouched = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    console.log('[UserDashboard] Fetching tasks not touched for userId:', userId);
    const oneWeekAgo = subDays(new Date(), 7);
    
    const allTasks = await prisma.task.findMany({
      where: {
        AND: [
          {
            OR: [
              { assigneeId: userId },
              { creatorId: userId },
            ],
          },
          {
            status: { notIn: ['completed', 'approved'] },
            createdAt: { lt: oneWeekAgo },
          },
        ],
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
      },
    });

    const taskIds = allTasks.map(t => t.id);
    const lastActivityMap = new Map<string, Date>();
    
    if (taskIds.length > 0) {
      // Check all activity sources (same logic as executive dashboard)
      const [taskActivities, comments, attachments, subtasks, reminderAcks] = await Promise.all([
        prisma.taskActivity.findMany({
          where: { taskId: { in: taskIds } },
          select: { taskId: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.comment.findMany({
          where: { taskId: { in: taskIds } },
          select: { taskId: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.attachment.findMany({
          where: { taskId: { in: taskIds } },
          select: { taskId: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.subtask.findMany({
          where: { parentTaskId: { in: taskIds } },
          select: { parentTaskId: true, updatedAt: true },
          orderBy: { updatedAt: 'desc' },
        }),
        prisma.reminderAcknowledgment.findMany({
          where: { taskId: { in: taskIds } },
          select: { taskId: true, acknowledgedAt: true },
          orderBy: { acknowledgedAt: 'desc' },
        }),
      ]);

      const allActivities = [
        ...taskActivities.map(a => ({ taskId: a.taskId, date: a.createdAt })),
        ...comments.map(c => ({ taskId: c.taskId, date: c.createdAt })),
        ...attachments.map(a => ({ taskId: a.taskId, date: a.createdAt })),
        ...subtasks.map(s => ({ taskId: s.parentTaskId!, date: s.updatedAt })),
        ...reminderAcks.map(r => ({ taskId: r.taskId, date: r.acknowledgedAt })),
      ];

      for (const activity of allActivities) {
        const existing = lastActivityMap.get(activity.taskId);
        if (!existing || activity.date > existing) {
          lastActivityMap.set(activity.taskId, activity.date);
        }
      }
    }

    const tasksNotTouched: any[] = [];
    const now = new Date();
    
    for (const task of allTasks) {
      const lastActivityDate = lastActivityMap.get(task.id);
      const lastTouchDate = lastActivityDate || task.createdAt;
      const daysSinceTouch = differenceInDays(now, lastTouchDate);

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

    tasksNotTouched.sort((a, b) => b.daysSinceTouch - a.daysSinceTouch);

    console.log('[UserDashboard] Tasks not touched found:', tasksNotTouched.length, 'out of', allTasks.length, 'total tasks');

    res.json({
      count: tasksNotTouched.length,
      items: tasksNotTouched,
    });
  } catch (error: any) {
    console.error('Error fetching user tasks not touched:', error);
    res.status(500).json({ error: 'Failed to fetch user tasks not touched' });
  }
};

