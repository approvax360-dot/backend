import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { getOrganizationUserIds, buildTaskOrganizationFilter } from '../utils/organizationFilter';
import { buildTaskAccessFilter } from '../utils/taskAccessFilter';
import { subDays, startOfDay, endOfDay } from 'date-fns';
import { Task, TaskApprover, Comment, Department } from '@prisma/client';
import { cache, buildCacheKey } from '../utils/cacheProvider';

// Dashboards recompute many aggregations live; cache the assembled response for
// a short window (DATA_ACCESS_STANDARDS §8/§9 — dashboards 30-60s). Keyed by
// org + user (+ role) so tenant isolation and per-user scoping are preserved.
const DASHBOARD_CACHE_TTL = 30 * 1000;

export const getDashboardStats = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;

    const cacheKey = buildCacheKey('dashboard-stats', req.user!.organizationId, userId);
    const cached = cache.get<any>(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const orgUserIds = await getOrganizationUserIds(req);
    
    // Build task filter - if user has organization, only show tasks from users in same org
    const orgTaskFilter = await buildTaskOrganizationFilter(req);
    const taskFilterBase = orgUserIds.length > 0
      ? {
          OR: [
            { creatorId: { in: orgUserIds } },
            { assigneeId: { in: orgUserIds } },
          ],
        }
      : {
          OR: [{ creatorId: userId }, { assigneeId: userId }],
        };

    // Combine with organization filter
    const taskWhere = Object.keys(orgTaskFilter).length > 0
      ? {
          AND: [
            taskFilterBase,
            orgTaskFilter,
          ],
        }
      : taskFilterBase;

    // My Tasks - use select to exclude subtasksReviewedAt (stored as string in MongoDB)
    const myTasks = await prisma.task.findMany({
      where: taskWhere,
      select: {
        id: true,
        title: true,
        description: true,
        status: true,
        priority: true,
        startDate: true,
        dueDate: true,
        createdAt: true,
        updatedAt: true,
        creatorId: true,
        assigneeId: true,
        departmentId: true,
        projectId: true,
        folderId: true,
        amount: true,
        approvalType: true,
        flagId: true,
        // Exclude subtasksReviewedAt - not needed for dashboard
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: true,
        _count: {
          select: {
            approvers: { where: { status: 'pending' } },
            comments: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    // Approval Bucket Count - includes both tasks and documents
    // Must match getApprovalBucket logic exactly - only count if user is next in line
    const [taskApprovals, documentApprovals] = await Promise.all([
      // Fetch task approvals with all approvers to check if user is next
      prisma.taskApprover.findMany({
        where: {
          approverUserId: userId,
          status: 'pending',
          task: {
            // Only count tasks that are actually submitted for approval
            status: { in: ['pending_approval', 'completed'] },
            ...(Object.keys(orgTaskFilter).length > 0 && orgTaskFilter),
          },
        },
        include: {
          task: {
            include: {
              approvers: {
                orderBy: { levelOrder: 'asc' },
                select: {
                  levelOrder: true,
                  status: true,
                },
              },
            },
          },
        },
      }),
      // Fetch document approvals with all approvers to check if user is next
      prisma.documentApprover.findMany({
      where: {
        approverUserId: userId,
        status: 'pending',
          document: {
            status: { in: ['submitted', 'changes_requested'] }, // Documents in approval workflow
            ...(orgUserIds.length > 0 && {
              createdById: { in: orgUserIds },
        }),
      },
        },
        include: {
          document: {
            include: {
              approvers: {
                orderBy: { levelOrder: 'asc' },
                select: {
                  levelOrder: true,
                  status: true,
                },
              },
            },
          },
        },
      }),
    ]);
    
    // Helper to check if user is next in line (all previous approvers are approved)
    const isNextApprover = (userApproval: { levelOrder: number; status: string }, allApprovers: Array<{ levelOrder: number; status: string }>): boolean => {
      const previousApprovers = allApprovers.filter((a) => a.levelOrder < userApproval.levelOrder);
      return previousApprovers.every((a) => a.status === 'approved');
    };
    
    // Filter to only count approvals where user is next in line
    const taskApprovalCount = taskApprovals.filter((approval) => {
      if (!approval.task || !approval.task.approvers) return false;
      return isNextApprover(
        { levelOrder: approval.levelOrder, status: approval.status },
        approval.task.approvers.map(a => ({ levelOrder: a.levelOrder, status: a.status }))
      );
    }).length;
    
    const documentApprovalCount = documentApprovals.filter((approval) => {
      if (!approval.document || !approval.document.approvers) return false;
      return isNextApprover(
        { levelOrder: approval.levelOrder, status: approval.status },
        approval.document.approvers.map(a => ({ levelOrder: a.levelOrder, status: a.status }))
      );
    }).length;
    
    const approvalBucketCount = taskApprovalCount + documentApprovalCount;

    // Overdue Tasks (tasks created more than 7 days ago and still open/in_progress)
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

    const overdueTasks = await prisma.task.findMany({
      where: {
        ...taskWhere,
        status: { in: ['open', 'in_progress', 'pending_approval'] },
        createdAt: { lt: sevenDaysAgo },
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: true,
      },
      orderBy: { createdAt: 'asc' },
    });

    // Task counts by status
    const taskCounts = {
      open: await prisma.task.count({
        where: {
          ...taskWhere,
          status: 'open',
        },
      }),
      in_progress: await prisma.task.count({
        where: {
          ...taskWhere,
          status: 'in_progress',
        },
      }),
      pending_approval: await prisma.task.count({
        where: {
          ...taskWhere,
          status: 'pending_approval',
        },
      }),
      approved: await prisma.task.count({
        where: {
          ...taskWhere,
          status: 'approved',
        },
      }),
      completed: await prisma.task.count({
        where: {
          ...taskWhere,
          status: 'completed',
        },
      }),
    };

    const result = {
      myTasks,
      approvalBucketCount,
      overdueTasks,
      taskCounts,
    };

    cache.set(cacheKey, result, DASHBOARD_CACHE_TTL);
    res.json(result);
  } catch (error: any) {
    console.error('Get dashboard stats error:', error);
    res.status(500).json({ error: 'Failed to fetch dashboard stats' });
  }
};

export const getAdminDashboardStats = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const role = req.user!.role;
    
    // Only admin and HOD can access admin dashboard
    if (role !== 'admin' && role !== 'hod') {
      res.status(403).json({ error: 'Access denied: Admin or HOD role required' });
      return;
    }

    // Cache key includes role + userId because HOD results are scoped to the
    // requester's department/team, while admin results are org-wide.
    const cacheKey = buildCacheKey('admin-dashboard-stats', req.user!.organizationId, role, userId);
    const cachedAdmin = cache.get<any>(cacheKey);
    if (cachedAdmin) {
      res.json(cachedAdmin);
      return;
    }

    console.log('[Admin Dashboard] Step 1: Getting org user IDs...');
    const orgUserIds = await getOrganizationUserIds(req);
    console.log('[Admin Dashboard] Step 2: Building org task filter...', { orgUserIdsCount: orgUserIds.length });
    let orgTaskFilter: any = {};
    try {
      orgTaskFilter = await buildTaskOrganizationFilter(req);
      console.log('[Admin Dashboard] Step 3: Org task filter built', { hasFilter: Object.keys(orgTaskFilter).length > 0 });
    } catch (filterError: any) {
      console.error('[Admin Dashboard] Error building org task filter:', filterError);
      orgTaskFilter = {};
    }
    
    // Build role-based access filter
    const accessFilter = await buildTaskAccessFilter(req);
    console.log('[Admin Dashboard] Step 4: Access filter built', { role, hasAccessFilter: Object.keys(accessFilter).length > 0 });
    
    console.log('[Admin Dashboard] Starting stats fetch', { userId, role, orgUserIdsCount: orgUserIds.length, isSuperAdmin: req.user?.isSuperAdmin });
    
    // Build task filter based on role
    let taskWhere: any = {};
    
    if (role === 'admin') {
      // Admin sees all tasks (with organization filter if applicable)
      if (orgUserIds.length > 0) {
        taskWhere = {
          OR: [
            { creatorId: { in: orgUserIds } },
            { assigneeId: { in: orgUserIds } },
          ],
        };
      } else if (req.user?.isSuperAdmin) {
        // Super admin - no filter, see all tasks
        taskWhere = {};
      } else {
        // Regular admin without org - only their tasks
        taskWhere = {
          OR: [{ creatorId: userId }, { assigneeId: userId }],
        };
      }
    } else {
      // HOD: use accessFilter (department and team tasks)
      taskWhere = accessFilter;
      
      // Also apply organization filter if needed
      if (Object.keys(orgTaskFilter).length > 0) {
        taskWhere = {
          AND: [
            accessFilter,
            orgTaskFilter,
          ],
        };
      }
    }
    
    // Separate filter for queries that include relations (need to filter null creators)
    // For MongoDB, we filter by ensuring creatorId is in a non-empty list or matches a specific value
    // Since we're already filtering by orgUserIds or userId, we can add an additional check
    const taskWhereWithRelations = Object.keys(taskWhere).length > 0
      ? {
          AND: [
            taskWhere,
            // Filter out tasks where creatorId is null by ensuring it matches one of our user IDs
            // This works because if creatorId is in orgUserIds, it can't be null
            // For assignee-only matches, we'll handle in the query itself
          ],
        }
      : {};
    
    // For queries that need creator relation, we must ensure creatorId is not null
    // We'll add this check in the mergeTaskWhere function
    
    // Helper function to merge taskWhere with additional conditions (for queries with relations)
    // This ensures we only get tasks with non-null creatorId when including creator relation
    const mergeTaskWhere = (additionalConditions: any) => {
      // For queries that include creator relation, we must ensure creatorId is in our filter
      // This guarantees creatorId is not null
      if (role === 'hod') {
        // For HOD, accessFilter already handles team members, so we can use it directly
        // But we need to ensure creatorId is not null - accessFilter includes creatorId in teamMemberIds
        return {
          AND: [
            taskWhere, // Already includes accessFilter
            additionalConditions,
          ],
        };
      } else if (orgUserIds.length > 0) {
        return {
          AND: [
            { creatorId: { in: orgUserIds } }, // Creator must be in org (not null)
            additionalConditions,
          ],
        };
      } else if (!req.user?.isSuperAdmin) {
        return {
          AND: [
            { creatorId: userId }, // Creator must be the user (not null)
            additionalConditions,
          ],
        };
      } else {
        // Super admin - can't filter by creatorId, so we'll accept that some might fail
        // In practice, this should be rare
        return additionalConditions;
      }
    };
    
    // Helper for simple merges (for count queries - no relation includes needed)
    const simpleMerge = (additionalConditions: any) => {
      if (Object.keys(taskWhere).length > 0) {
        return {
          AND: [
            taskWhere,
            additionalConditions,
          ],
        };
      } else {
        return additionalConditions;
      }
    };

    // Date ranges
    const now = new Date();
    const todayStart = startOfDay(now);
    const todayEnd = endOfDay(now);
    const weekStart = startOfDay(subDays(now, 7));
    const monthStart = startOfDay(subDays(now, 30));

    // Key Metrics
    console.log('[Admin Dashboard] Step 4: Counting total tasks...');
    const totalTasks = await prisma.task.count({ where: taskWhere });
    console.log('[Admin Dashboard] Step 5: Total tasks counted', { totalTasks });
    
    // Unassigned tasks (tasks with no assignee)
    let unassignedTasks: Task[] = [];
    try {
      unassignedTasks = await prisma.task.findMany({
        where: mergeTaskWhere({
          assigneeId: null, // No assignee
          status: { in: ['open', 'in_progress', 'pending_approval'] },
        }),
        include: {
          creator: { 
            select: { id: true, name: true, email: true },
          },
          department: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      });
    } catch (error) {
      console.error('Error fetching unassigned tasks:', error);
      unassignedTasks = [];
    }
    
    // Overdue tasks (past due date or > 7 days old and still open) - only assigned tasks
    const sevenDaysAgo = subDays(now, 7);
    let overdueTasks: Task[] = [];
    try {
      overdueTasks = await prisma.task.findMany({
        where: mergeTaskWhere({
          assigneeId: { not: null }, // Only assigned tasks
          OR: [
            {
              dueDate: { lt: now },
              status: { in: ['open', 'in_progress', 'pending_approval'] },
            },
            {
              createdAt: { lt: sevenDaysAgo },
              status: { in: ['open', 'in_progress', 'pending_approval'] },
              dueDate: null,
            },
          ],
        }),
        include: {
          creator: { 
            select: { id: true, name: true, email: true },
          },
          assignee: { 
            select: { id: true, name: true, email: true },
          },
          department: true,
        },
        orderBy: { createdAt: 'asc' },
        take: 10,
      });
    } catch (error) {
      console.error('Error fetching overdue tasks:', error);
      overdueTasks = [];
    }

    // Pending approvals - only count tasks actually submitted for approval
    const approvalWhere: any = {
      status: 'pending',
      task: {
        // Only count tasks that are actually submitted for approval
        status: { in: ['pending_approval', 'completed'] },
      },
    };
    
    // Add organization filter for approvals if we have org users
    if (orgUserIds.length > 0) {
      // Only get tasks where creator is in org (ensures creatorId is not null for relation)
      approvalWhere.task = {
        ...approvalWhere.task,
        creatorId: { in: orgUserIds },
      };
    } else if (!req.user?.isSuperAdmin) {
      // Regular user - only their approvals
      approvalWhere.approverUserId = userId;
    }
    
    let pendingApprovals: TaskApprover[] = [];
    try {
      pendingApprovals = await prisma.taskApprover.findMany({
        where: approvalWhere,
        include: {
          task: {
            include: {
              creator: { select: { id: true, name: true, email: true } },
              assignee: { select: { id: true, name: true, email: true } },
              department: true,
            },
          },
          approver: { select: { id: true, name: true, email: true } },
        },
        orderBy: [
          { levelOrder: 'asc' },
          { task: { createdAt: 'desc' } },
        ],
        take: 10,
      });
    } catch (error) {
      console.error('Error fetching pending approvals:', error);
      pendingApprovals = [];
    }

    // Completed tasks by period
    const completedToday = await prisma.task.count({
      where: simpleMerge({
        status: 'completed',
        updatedAt: { gte: todayStart, lte: todayEnd },
      }),
    });

    const completedThisWeek = await prisma.task.count({
      where: simpleMerge({
        status: 'completed',
        updatedAt: { gte: weekStart },
      }),
    });

    const completedThisMonth = await prisma.task.count({
      where: simpleMerge({
        status: 'completed',
        updatedAt: { gte: monthStart },
      }),
    });

    // Active tasks (in_progress)
    const activeTasks = await prisma.task.count({
      where: simpleMerge({
        status: 'in_progress',
      }),
    });

    // Rejected tasks this month
    const rejectedTasks = await prisma.task.count({
      where: simpleMerge({
        status: 'rejected',
        updatedAt: { gte: monthStart },
      }),
    });

    // Status distribution for charts
    const statusDistribution = await Promise.all([
      { status: 'open', count: await prisma.task.count({ where: simpleMerge({ status: 'open' }) }) },
      { status: 'in_progress', count: await prisma.task.count({ where: simpleMerge({ status: 'in_progress' }) }) },
      { status: 'pending_approval', count: await prisma.task.count({ where: simpleMerge({ status: 'pending_approval' }) }) },
      { status: 'approved', count: await prisma.task.count({ where: simpleMerge({ status: 'approved' }) }) },
      { status: 'completed', count: await prisma.task.count({ where: simpleMerge({ status: 'completed' }) }) },
      { status: 'rejected', count: await prisma.task.count({ where: simpleMerge({ status: 'rejected' }) }) },
    ]);

    // Recent tasks
    let recentTasks: Task[] = [];
    try {
      recentTasks = await prisma.task.findMany({
        where: taskWhere,
        include: {
          creator: { 
            select: { id: true, name: true, email: true },
          },
          assignee: { 
            select: { id: true, name: true, email: true },
          },
          department: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      });
    } catch (error) {
      console.error('Error fetching recent tasks:', error);
      recentTasks = [];
    }

    // Recent approvals (approved/rejected actions)
    let recentApprovals: TaskApprover[] = [];
    try {
      const recentApprovalWhere: any = {
        status: { in: ['approved', 'rejected'] },
        actionAt: { not: null },
      };
      
      if (orgUserIds.length > 0) {
        // Only get tasks where creator is in org (ensures creatorId is not null)
        recentApprovalWhere.task = {
          creatorId: { in: orgUserIds },
        };
      } else if (!req.user?.isSuperAdmin) {
        recentApprovalWhere.approverUserId = userId;
      }
      
      recentApprovals = await prisma.taskApprover.findMany({
        where: recentApprovalWhere,
        include: {
          task: {
            select: {
              id: true,
              title: true,
              creator: { select: { id: true, name: true, email: true } },
            },
          },
          approver: { select: { id: true, name: true, email: true } },
        },
        orderBy: { actionAt: 'desc' },
        take: 10,
      });
    } catch (error) {
      console.error('Error fetching recent approvals:', error);
      recentApprovals = [];
    }

    // Recent comments
    let recentComments: Comment[] = [];
    try {
      const commentWhere: any = {};
      
      // If we have org filter, apply it to task relation
      if (Object.keys(orgTaskFilter).length > 0) {
        // Use orgTaskFilter - it should handle creator filtering
        commentWhere.task = orgTaskFilter;
      } else if (orgUserIds.length > 0) {
        // Filter by tasks created by org users (ensures creatorId is not null)
        commentWhere.task = {
          creatorId: { in: orgUserIds },
        };
      } else if (!req.user?.isSuperAdmin) {
        // Regular user without org - only their tasks (creator must be the user)
        commentWhere.task = {
          creatorId: userId,
        };
      }
      // Super admin - no filter needed, but we'll only get comments for tasks that exist
      
      recentComments = await prisma.comment.findMany({
        where: commentWhere,
        include: {
          user: { select: { id: true, name: true, email: true } },
          task: {
            select: {
              id: true,
              title: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 5,
      });
    } catch (commentError) {
      console.error('Error fetching recent comments:', commentError);
      recentComments = [];
    }

    // Approval queue summary - urgent = pending approvals for tasks created > 3 days ago
    // Only count tasks actually submitted for approval
    const urgentApprovalWhere: any = {
      status: 'pending',
      task: {
        // Only count tasks that are actually submitted for approval
        status: { in: ['pending_approval', 'completed'] },
      },
    };
    
    if (orgUserIds.length > 0) {
      // Only get tasks where creator is in org and task was created more than 3 days ago
      urgentApprovalWhere.task = {
        ...urgentApprovalWhere.task,
        AND: [
          { creatorId: { in: orgUserIds } },
          { createdAt: { lt: subDays(now, 3) } },
        ],
      };
    } else if (!req.user?.isSuperAdmin) {
      urgentApprovalWhere.approverUserId = userId;
      urgentApprovalWhere.task = {
        ...urgentApprovalWhere.task,
        createdAt: { lt: subDays(now, 3) },
      };
    } else {
      // Super admin - filter by task creation date
      urgentApprovalWhere.task = {
        ...urgentApprovalWhere.task,
        createdAt: { lt: subDays(now, 3) },
      };
    }
    
    const urgentApprovals = await prisma.taskApprover.count({
      where: urgentApprovalWhere,
    });

    // Performance metrics
    const completedTasks = await prisma.task.count({
      where: simpleMerge({
        status: 'completed',
      }),
    });

    const completionRate = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

    // Average approval time (in hours) - calculate from approved tasks
    let avgApprovalTime = 0;
    try {
      // First, get tasks created in the last month that match our filter
      const taskFilter: any = {
        createdAt: { gte: monthStart },
      };
      
      if (orgUserIds.length > 0) {
        taskFilter.creatorId = { in: orgUserIds };
      } else if (!req.user?.isSuperAdmin) {
        taskFilter.creatorId = userId;
      }
      
      // Get task IDs first
      const tasksInPeriod = await prisma.task.findMany({
        where: taskFilter,
        select: { id: true },
      });
      
      const taskIds = tasksInPeriod.map(t => t.id);
      
      if (taskIds.length === 0) {
        avgApprovalTime = 0;
      } else {
        // Now query approvers for these tasks
        const approvedApproverWhere: any = {
          status: 'approved',
          actionAt: { not: null },
          taskId: { in: taskIds },
        };
        
        if (!req.user?.isSuperAdmin && orgUserIds.length === 0) {
          approvedApproverWhere.approverUserId = userId;
        }
        
        const approvedApprovers = await prisma.taskApprover.findMany({
          where: approvedApproverWhere,
          include: {
            task: {
              select: {
                createdAt: true,
              },
            },
          },
          take: 100,
        });

        // Calculate using task.createdAt and actionAt
        if (approvedApprovers.length > 0) {
          // Filter out any records with missing data (skip problematic old data)
          const validApprovers = approvedApprovers.filter(
            (approver) => approver.actionAt && approver.task?.createdAt
          );
          
          if (validApprovers.length > 0) {
            const totalHours = validApprovers.reduce((sum, approver) => {
              if (approver.actionAt && approver.task?.createdAt) {
                const hours = 
                  (new Date(approver.actionAt).getTime() - 
                   new Date(approver.task.createdAt).getTime()) / 
                  (1000 * 60 * 60);
                return sum + hours;
              }
              return sum;
            }, 0);
            
            avgApprovalTime = Math.round(totalHours / validApprovers.length);
          }
        }
      }
    } catch (error) {
      console.error('[Admin Dashboard] Error calculating average approval time:', error);
      avgApprovalTime = 0; // Return 0 if calculation fails
    }

    // User activity
    const activeUsersToday = await prisma.user.count({
      where: {
        ...(orgUserIds.length > 0 && { id: { in: orgUserIds } }),
        active: true,
      },
    });

    const tasksCreatedToday = await prisma.task.count({
      where: simpleMerge({
        createdAt: { gte: todayStart, lte: todayEnd },
      }),
    });

    const tasksCompletedToday = completedToday;

    // Department performance
    let departmentStats: Department[] = [];
    try {
      departmentStats = await prisma.department.findMany({
        where: {
          ...(orgUserIds.length > 0 && {
            users: {
              some: {
                id: { in: orgUserIds },
              },
            },
          }),
        },
        include: {
          _count: {
            select: {
              tasks: true,
            },
          },
        },
      });
    } catch (deptError) {
      console.error('Error fetching departments:', deptError);
      departmentStats = [];
    }

    const departmentPerformance = await Promise.all(
      departmentStats.map(async (dept) => {
                 try {
                   const deptTasks = await prisma.task.count({
                     where: simpleMerge({
                       departmentId: dept.id,
                     }),
                   });
                   const deptCompleted = await prisma.task.count({
                     where: simpleMerge({
                       departmentId: dept.id,
                       status: 'completed',
                     }),
                   });
          return {
            department: dept.name,
            total: deptTasks,
            completed: deptCompleted,
            rate: deptTasks > 0 ? Math.round((deptCompleted / deptTasks) * 100) : 0,
          };
        } catch (error) {
          console.error(`Error processing department ${dept.id}:`, error);
          return {
            department: dept.name,
            total: 0,
            completed: 0,
            rate: 0,
          };
        }
      })
    );

    // Sort by completion rate and take top 5
    const topDepartments = departmentPerformance
      .filter(dept => dept.total > 0) // Only include departments with tasks
      .sort((a, b) => b.rate - a.rate)
      .slice(0, 5);

    const result = {
      metrics: {
        totalTasks,
        overdueTasks: overdueTasks.length,
        unassignedTasks: unassignedTasks.length,
        pendingApprovals: pendingApprovals.length,
        completedTasks: {
          today: completedToday,
          week: completedThisWeek,
          month: completedThisMonth,
        },
        activeTasks,
        rejectedTasks,
      },
      charts: {
        statusDistribution,
        departmentPerformance: topDepartments,
      },
      recentActivity: {
        tasks: recentTasks,
        approvals: recentApprovals,
        comments: recentComments,
      },
      overdueTasks,
      unassignedTasks,
      approvalQueue: {
        total: pendingApprovals.length,
        urgent: urgentApprovals,
        items: pendingApprovals.slice(0, 5),
      },
      performance: {
        completionRate,
        avgApprovalTime,
        userActivity: {
          activeUsers: activeUsersToday,
          tasksCreated: tasksCreatedToday,
          tasksCompleted: tasksCompletedToday,
        },
        topDepartments,
      },
    };

    cache.set(cacheKey, result, DASHBOARD_CACHE_TTL);
    res.json(result);
  } catch (error: any) {
    console.error('[Admin Dashboard] FATAL ERROR:', error);
    console.error('[Admin Dashboard] Error name:', error?.name);
    console.error('[Admin Dashboard] Error message:', error?.message);
    console.error('[Admin Dashboard] Error stack:', error?.stack);
    if (error?.meta) {
      console.error('[Admin Dashboard] Prisma error meta:', JSON.stringify(error.meta, null, 2));
    }
    if (error?.code) {
      console.error('[Admin Dashboard] Error code:', error.code);
    }
    res.status(500).json({ 
      error: 'Failed to fetch admin dashboard stats',
      message: error?.message || 'Unknown error',
      details: process.env.NODE_ENV === 'development' ? {
        stack: error?.stack,
        name: error?.name,
        code: error?.code,
        meta: error?.meta,
      } : undefined
    });
  }
};
