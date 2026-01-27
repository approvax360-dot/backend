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
 * Helper function to check if a user is the next approver in line
 * (i.e., all previous approvers with lower levelOrder have status 'approved')
 */
const isNextApprover = (userApproval: { levelOrder: number; status: string }, allApprovers: Array<{ levelOrder: number; status: string }>): boolean => {
  const previousApprovers = allApprovers.filter(
    (a) => a.levelOrder < userApproval.levelOrder
  );
  return previousApprovers.every((a) => a.status === 'approved');
};

/**
 * GET /api/user-dashboard/sla-summary
 * Get SLA summary for current user's tasks
 */
export const getUserSlaSummary = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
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
            status: { in: ['open', 'in_progress'] },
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
    const now = new Date();
    const threeDaysAgo = startOfDay(subDays(now, 3));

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
              { status: 'overdue' },
              {
                status: { in: ['open', 'in_progress', 'pending_approval'] },
                dueDate: { not: null, lt: threeDaysAgo },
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

    // Filter: overdue by more than 3 days (only tasks with dueDate)
    const filteredTasks = tasks.filter((task) => {
      if (!task.dueDate) return false; // Skip tasks without due date
      const overdueBy = differenceInDays(now, task.dueDate);
      return overdueBy > 3;
    });

    res.json({
      count: filteredTasks.length,
      slaDays: 3,
      tasks: filteredTasks.map((task) => {
        const overdueBy = differenceInDays(now, task.dueDate!);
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
            approvers: {
              orderBy: { levelOrder: 'asc' },
              select: {
                id: true,
                levelOrder: true,
                status: true,
                approverUserId: true,
              },
            },
          },
        },
      },
    });

    // Filter: only show if user is next in line
    const filteredApprovals = approvals.filter((approval) => {
      if (!approval.task || !approval.task.approvers) {
        return false;
      }
      
      const isNext = isNextApprover(
        { levelOrder: approval.levelOrder, status: approval.status },
        approval.task.approvers.map(a => ({ levelOrder: a.levelOrder, status: a.status }))
      );
      
      return isNext;
    });

    // Sort by task creation date (oldest first) in memory
    filteredApprovals.sort((a, b) => {
      if (!a.task || !b.task) return 0;
      return a.task.createdAt.getTime() - b.task.createdAt.getTime();
    });

    const breakdown = {
      lessThan1Day: 0,
      oneToThreeDays: 0,
      moreThan3Days: 0,
    };

    // Helper function to get the date when approval was actually requested
    const getPendingSince = (task: any): Date => {
      // Use task.updatedAt when status is pending_approval (when it entered approval queue)
      // This is more accurate than using task.createdAt which could be weeks/months old
      if (task.status === 'pending_approval') {
        return task.updatedAt;
      }
      // Fall back to createdAt for completed tasks that are still in approval
      return task.createdAt;
    };

    filteredApprovals.forEach((approval) => {
      if (!approval.task) return;
      const pendingSince = getPendingSince(approval.task);
      const daysPending = differenceInDays(now, pendingSince);
      if (daysPending < 1) breakdown.lessThan1Day++;
      else if (daysPending <= 3) breakdown.oneToThreeDays++;
      else breakdown.moreThan3Days++;
    });

    // Filter out any approvals with missing tasks
    const validApprovals = filteredApprovals.filter(a => a.task);

    const response = {
      total: validApprovals.length,
      breakdown,
      pendingWithWhom: [{
        approverId: userId,
        approverName: req.user!.name || 'You',
        approverRole: req.user!.role || 'User',
        pendingCount: validApprovals.length,
        longestPending: validApprovals.length > 0
          ? differenceInDays(now, getPendingSince(validApprovals[0].task))
          : 0,
      }],
      items: validApprovals.map((a) => {
        const pendingSince = getPendingSince(a.task);
        return {
          id: a.task.id,
          title: a.task.title,
          createdAt: a.task.createdAt.toISOString(),
          daysPending: differenceInDays(now, pendingSince),
        };
      }),
    };

    res.json(response);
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
            approvers: {
              orderBy: { levelOrder: 'asc' },
              select: {
                id: true,
                levelOrder: true,
                status: true,
                approverUserId: true,
              },
            },
          },
        },
      },
    });

    // Filter: only show if user is next in line
    const filteredDocApprovals = docApprovals.filter((approval) => {
      if (!approval.document || !approval.document.approvers) return false;
      
      const isNext = isNextApprover(
        { levelOrder: approval.levelOrder, status: approval.status },
        approval.document.approvers.map(a => ({ levelOrder: a.levelOrder, status: a.status }))
      );
      
      return isNext;
    });

    // Sort by document creation date (oldest first) in memory
    filteredDocApprovals.sort((a, b) => {
      if (!a.document || !b.document) return 0;
      return a.document.createdAt.getTime() - b.document.createdAt.getTime();
    });

    // Filter out any approvals with missing documents
    const validDocApprovals = filteredDocApprovals.filter(a => a.document);

    // Helper function to get the date when document approval was actually requested
    const getDocumentPendingSince = (document: any): Date => {
      // Use submittedAt if available (when document was submitted for approval)
      if (document.submittedAt) {
        return document.submittedAt;
      }
      // Fall back to updatedAt when status is submitted (when it entered approval queue)
      if (document.status === 'submitted') {
        return document.updatedAt;
      }
      // Last resort: use createdAt
      return document.createdAt;
    };


    res.json({
      count: validDocApprovals.length,
      documents: validDocApprovals.map((approval) => {
        const pendingSince = getDocumentPendingSince(approval.document);
        return {
          id: approval.document.id,
          documentName: approval.document.title,
          pendingWith: req.user!.name || 'You',
          pendingWithRole: req.user!.role || 'User',
          daysPending: differenceInDays(now, pendingSince),
          createdAt: approval.document.createdAt.toISOString(),
        };
      }),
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
      orderBy: { updatedAt: 'desc'       },
    });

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


    res.json({
      count: tasksNotTouched.length,
      items: tasksNotTouched,
    });
  } catch (error: any) {
    console.error('Error fetching user tasks not touched:', error);
    res.status(500).json({ error: 'Failed to fetch user tasks not touched' });
  }
};

