import prisma from '../database';
import { isNextApprover } from '../utils/approvalUtils';

const ORG_WAITING_ON_CAP = 500;

/**
 * Admin scope=all: every active task in the org that sits with someone other than its creator.
 * Same item shape as buildWaitingOnItems; `toUser` is the person currently holding it
 * (assignee, or the next pending approver while in approval).
 */
export async function buildOrgWaitingOnItems(organizationId: string | null | undefined) {
  const tasks = await prisma.task.findMany({
    where: {
      ...(organizationId ? { organizationId } : {}),
      status: { in: ['open', 'in_progress', 'overdue', 'rejected', 'changes_requested', 'pending_approval'] },
    },
    include: {
      creator: { select: { id: true, name: true, email: true } },
      assignee: { select: { id: true, name: true, email: true } },
      department: { select: { id: true, name: true } },
      project: { select: { id: true, name: true, color: true } },
      folder: { select: { id: true, name: true, color: true } },
      approvers: {
        orderBy: { levelOrder: 'asc' },
        select: {
          levelOrder: true,
          status: true,
          approver: { select: { id: true, name: true, email: true } },
        },
      },
    },
    orderBy: { updatedAt: 'desc' },
    take: ORG_WAITING_ON_CAP,
  });

  const items: any[] = [];
  for (const task of tasks) {
    let toUser: { id: string; name: string; email: string } | null = null;
    if (task.status === 'pending_approval') {
      const levels = task.approvers.map((a) => ({ levelOrder: a.levelOrder, status: a.status }));
      const next = task.approvers.find(
        (a) => a.status === 'pending' && isNextApprover({ levelOrder: a.levelOrder, status: a.status }, levels),
      );
      toUser = next?.approver ?? null;
    } else if (task.assignee && task.assignee.id !== task.creatorId) {
      toUser = task.assignee;
    }
    if (!toUser) continue;
    items.push({
      id: `org-${task.id}`,
      task: {
        id: task.id,
        title: task.title,
        status: task.status,
        creator: task.creator,
        assignee: task.assignee,
        department: task.department,
        project: task.project,
        folder: task.folder,
        dueDate: task.dueDate,
        createdAt: task.createdAt,
      },
      forwardedAt: task.updatedAt || task.createdAt,
      toUser,
      forwardedBy: task.creator,
    });
  }
  return items;
}

export async function buildWaitingOnItems(userId: string) {
    // A rejected task is waiting on its assignee (to resubmit). When the viewer is that
    // assignee, it belongs in their Resubmission bucket, not in their own Waiting On.
    const isOwnRejectedTask = (task: { status: string; assigneeId?: string | null }) =>
      task.status === 'rejected' && task.assigneeId === userId;

    // Find all task nodes where current user forwarded tasks to others
    // This includes tasks even if they were forwarded again by admin or others
    // The key is: if user X forwarded to Y, X should see it in waiting-on regardless of current assignee
    const forwardedNodes = await prisma.taskNode.findMany({
      where: {
        fromUserId: userId,
      },
      include: {
        task: {
          include: {
            creator: { select: { id: true, name: true, email: true } },
            assignee: { select: { id: true, name: true, email: true } },
            department: { select: { id: true, name: true } },
            project: { select: { id: true, name: true, color: true } },
            folder: { select: { id: true, name: true, color: true } },
          },
        },
        toUser: { select: { id: true, name: true, email: true } },
      },
      orderBy: { forwardedAt: 'desc' },
    });

    // Also find tasks where user is creator and task is assigned to someone
    // These are tasks assigned during creation (not forwarded)
    // Use two-step approach for MongoDB compatibility (nodes: { none: {} } doesn't work with MongoDB)
    // Include pending_approval tasks so creators can oversee all their created tasks
    const allAssignedTasks = await prisma.task.findMany({
      where: {
        creatorId: userId,
        assigneeId: { not: null },
        status: { not: 'completed' }, // Allow pending_approval and rejected so creators can see their tasks
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
        project: { select: { id: true, name: true, color: true } },
        folder: { select: { id: true, name: true, color: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Get task IDs that have nodes (forwarded tasks) - exclude these from assigned tasks
    // Only query if there are assigned tasks to check
    let taskIdsWithNodes = new Set<string>();
    if (allAssignedTasks.length > 0) {
      const tasksWithNodes = await prisma.taskNode.findMany({
        where: {
          taskId: { in: allAssignedTasks.map(t => t.id) },
        },
        select: {
          taskId: true,
        },
      });
      taskIdsWithNodes = new Set(tasksWithNodes.map(n => n.taskId));
    }

    // Filter out tasks that have nodes (forwarded tasks) - BUT keep them if user is creator
    // This allows creators to see tasks even if assignee forwarded them
    const assignedTasks = allAssignedTasks.filter(task => {
      if (isOwnRejectedTask(task)) return false;
      // If task has nodes, only exclude if user is NOT the creator
      // If user is creator, include it so they can see tasks forwarded by assignee
      if (taskIdsWithNodes.has(task.id)) {
        return task.creatorId === userId; // Keep if user is creator
      }
      return true; // Keep tasks without nodes
    });

    // Also find tasks created by user that have nodes (forwarded by someone else like assignee)
    // This ensures creators see all their tasks, even if forwarded by assignee
    // First, get all tasks created by user
    const allTasksCreatedByUser = await prisma.task.findMany({
      where: {
        creatorId: userId,
        status: { not: 'completed' },
      },
      select: {
        id: true,
      },
    });
    
    const allTaskIdsCreatedByUser = allTasksCreatedByUser.map(t => t.id);
    
    // Then find which of these tasks have nodes
    const tasksWithNodesForCreatedTasks = await prisma.taskNode.findMany({
      where: {
        taskId: { in: allTaskIdsCreatedByUser },
      },
      select: {
        taskId: true,
      },
      distinct: ['taskId'],
    });
    
    const taskIdsCreatedByUserWithNodes = new Set(tasksWithNodesForCreatedTasks.map(n => n.taskId));
    
    const tasksCreatedByUserWithNodes = taskIdsCreatedByUserWithNodes.size > 0 ? await prisma.task.findMany({
      where: {
        creatorId: userId,
        id: { in: Array.from(taskIdsCreatedByUserWithNodes) }, // All tasks created by user that have nodes
        status: { not: 'completed' },
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
        project: { select: { id: true, name: true, color: true } },
        folder: { select: { id: true, name: true, color: true } },
        nodes: {
          include: {
            fromUser: { select: { id: true, name: true, email: true } },
            toUser: { select: { id: true, name: true, email: true } },
          },
          orderBy: { forwardedAt: 'desc' },
          take: 1, // Get the most recent forward
        },
      },
      orderBy: { createdAt: 'desc' },
    }) : [];

    // Also find tasks where user is creator and status is pending_approval
    // This ensures creators can see all their tasks in pending_approval, regardless of assignee or nodes
    const pendingApprovalTasksCreatedByUser = await prisma.task.findMany({
      where: {
        creatorId: userId,
        status: 'pending_approval',
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
        project: { select: { id: true, name: true, color: true } },
        folder: { select: { id: true, name: true, color: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    // NEW: Find tasks where user is a pending approver (predefined approval workflows)
    // This includes tasks with approvalType: 'predefined', 'specific', or '360'
    const pendingApproverRecords = await prisma.taskApprover.findMany({
      where: {
        approverUserId: userId,
        status: 'pending',
      },
      include: {
        task: {
          include: {
            creator: { select: { id: true, name: true, email: true } },
            assignee: { select: { id: true, name: true, email: true } },
            department: { select: { id: true, name: true } },
            project: { select: { id: true, name: true, color: true } },
            folder: { select: { id: true, name: true, color: true } },
            approvers: {
              orderBy: { levelOrder: 'asc' },
              select: {
                levelOrder: true,
                status: true,
                approverUserId: true,
              },
            },
          },
        },
      },
    });
    // Sorted in memory: a task-relation orderBy makes Prisma $lookup every approver row.
    pendingApproverRecords.sort(
      (a, b) => (b.task?.createdAt?.getTime() ?? 0) - (a.task?.createdAt?.getTime() ?? 0)
    );

    // Build a set of task IDs that belong to the approval bucket for this user (pending_approval AND user is next approver)
    const approvalBucketTaskIds = new Set<string>();
    pendingApproverRecords.forEach((approverRecord) => {
      const task = approverRecord.task;
      if (!task || task.status !== 'pending_approval' || !task.approvers) return;
      const isNext = isNextApprover(
        { levelOrder: approverRecord.levelOrder, status: approverRecord.status },
        task.approvers.map((a) => ({ levelOrder: a.levelOrder, status: a.status }))
      );
      if (isNext) {
        approvalBucketTaskIds.add(task.id);
      }
    });

    // Filter to only include tasks that are still active (not completed). Rejected tasks stay
    // visible: whoever rejected (or forwarded) is waiting on the assignee to resubmit.
    // IMPORTANT: Don't filter by current assignee - user should see tasks they forwarded
    // even if admin forwarded it to someone else, because ultimately X needs to review
    // Include pending_approval tasks if user is the creator (so creators can oversee their tasks)
    const waitingOnItemsFromForwarded = forwardedNodes
      .filter((node) => {
        const status = node.task.status;
        // Exclude only completed
        // Include pending_approval if user is the creator (for oversight)
        if (status === 'completed') {
          return false;
        }
        // A rejected task is with its assignee for resubmission; not "waiting on" for them
        if (isOwnRejectedTask(node.task)) {
          return false;
        }
        // If pending_approval, only include if user is the creator
        // Use creator.id from the included relation
        if (status === 'pending_approval') {
          const isCreator = node.task.creator?.id === userId;
          return isCreator;
        }
        return true;
      })
      .map((node) => ({
        id: node.id,
        task: {
          id: node.task.id,
          title: node.task.title,
          status: node.task.status,
          creator: node.task.creator,
          assignee: node.task.assignee,
          department: node.task.department,
          project: node.task.project,
          folder: node.task.folder,
          dueDate: node.task.dueDate,
          createdAt: node.task.createdAt,
        },
        forwardedAt: node.forwardedAt,
        // A rejected task is waiting on whoever it was sent back to (the current assignee)
        toUser:
          node.task.status === 'rejected' && node.task.assignee
            ? node.task.assignee
            : node.toUser,
      }));

    // Map assigned tasks to waiting-on format
    const waitingOnItemsFromAssigned = assignedTasks.map((task) => ({
      id: `assigned-${task.id}`, // Use a unique ID format for assigned tasks
      task: {
        id: task.id,
        title: task.title,
        status: task.status,
        creator: task.creator,
        assignee: task.assignee,
        department: task.department,
        project: task.project,
        folder: task.folder,
        dueDate: task.dueDate,
        createdAt: task.createdAt,
      },
      forwardedAt: task.createdAt, // Use createdAt as the "forwardedAt" equivalent
      toUser: task.assignee, // The assignee is the person we're waiting on
    }));

    // Map tasks created by user that were forwarded by someone else (like assignee)
    const waitingOnItemsFromForwardedByOthers = tasksCreatedByUserWithNodes
      .filter((task) => !isOwnRejectedTask(task))
      .map((task) => {
      const latestNode = task.nodes?.[0]; // Most recent forward
      return {
        id: `forwarded-by-other-${task.id}`,
        task: {
          id: task.id,
          title: task.title,
          status: task.status,
          creator: task.creator,
          assignee: task.assignee,
          department: task.department,
          project: task.project,
          folder: task.folder,
          dueDate: task.dueDate,
          createdAt: task.createdAt,
        },
        forwardedAt: latestNode?.forwardedAt || task.updatedAt || task.createdAt,
        // A rejected task is waiting on whoever it was sent back to (the assignee)
        toUser:
          task.status === 'rejected'
            ? task.assignee || latestNode?.toUser
            : latestNode?.toUser || task.assignee, // Show who it was forwarded to
        forwardedBy: latestNode?.fromUser, // Show who forwarded it
      };
    });

    // Map pending_approval tasks created by user to waiting-on format
    const waitingOnItemsFromPendingApproval = pendingApprovalTasksCreatedByUser.map((task) => ({
      id: `pending-approval-${task.id}`, // Use a unique ID format for pending approval tasks
      task: {
        id: task.id,
        title: task.title,
        status: task.status,
        creator: task.creator,
        assignee: task.assignee,
        department: task.department,
        project: task.project,
        folder: task.folder,
        dueDate: task.dueDate,
        createdAt: task.createdAt,
      },
      forwardedAt: task.updatedAt || task.createdAt, // Use updatedAt when task went to approval
      toUser: task.assignee || task.creator, // Show assignee or creator
    }));

    // NEW: Map pending approver tasks to waiting-on format
    // Show:
    // - open/in_progress tasks where user is an approver
    // - pending_approval tasks where user is NOT the next approver (so they wait)
    // Exclude tasks that are in approval bucket (pending_approval AND user is next)
    const waitingOnItemsFromApprovers = pendingApproverRecords
      .filter((approverRecord) => {
        const status = approverRecord.task.status;
        const taskId = approverRecord.task.id;

        // Exclude tasks that are already in approval bucket for this user
        if (approvalBucketTaskIds.has(taskId)) {
          return false;
        }

        // Show approver items while task is still open/in_progress
        if (status === 'open' || status === 'in_progress') {
          return true;
        }

        // If task is pending_approval but not this user's turn, keep it in waiting-on
        if (status === 'pending_approval') {
          return true;
        }

        return false;
      })
      .map((approverRecord) => ({
        id: `approver-${approverRecord.id}`, // Use a unique ID format for approver tasks
        task: {
          id: approverRecord.task.id,
          title: approverRecord.task.title,
          status: approverRecord.task.status,
          creator: approverRecord.task.creator,
          assignee: approverRecord.task.assignee,
          department: approverRecord.task.department,
          project: approverRecord.task.project,
          folder: approverRecord.task.folder,
          dueDate: approverRecord.task.dueDate,
          createdAt: approverRecord.task.createdAt,
        },
        forwardedAt: approverRecord.task.updatedAt || approverRecord.task.createdAt, // Use task update time when it went to approval
        toUser: approverRecord.task.assignee || approverRecord.task.creator, // Show who the task is assigned to or creator
        approvalLevel: approverRecord.levelOrder, // Include approval level for context
      }));

    // Combine all five lists and remove duplicates based on task ID
    const allWaitingOnItemsMap = new Map<string, any>();
    
    // Add forwarded items (where user forwarded)
    waitingOnItemsFromForwarded.forEach(item => {
      if (!allWaitingOnItemsMap.has(item.task.id) && !approvalBucketTaskIds.has(item.task.id)) {
        allWaitingOnItemsMap.set(item.task.id, item);
      }
    });
    
    // Add assigned items (only if not already added)
    waitingOnItemsFromAssigned.forEach(item => {
      if (!allWaitingOnItemsMap.has(item.task.id) && !approvalBucketTaskIds.has(item.task.id)) {
        allWaitingOnItemsMap.set(item.task.id, item);
      }
    });
    
    // Add tasks forwarded by others (like assignee) - NEW
    waitingOnItemsFromForwardedByOthers.forEach(item => {
      if (!allWaitingOnItemsMap.has(item.task.id) && !approvalBucketTaskIds.has(item.task.id)) {
        allWaitingOnItemsMap.set(item.task.id, item);
      }
    });
    
    // Add pending_approval items created by user (only if not already added)
    waitingOnItemsFromPendingApproval.forEach(item => {
      if (!allWaitingOnItemsMap.has(item.task.id) && !approvalBucketTaskIds.has(item.task.id)) {
        allWaitingOnItemsMap.set(item.task.id, item);
      }
    });
    
    // Add approver items (only if not already added)
    waitingOnItemsFromApprovers.forEach(item => {
      if (!allWaitingOnItemsMap.has(item.task.id)) {
        allWaitingOnItemsMap.set(item.task.id, item);
      }
    });

    // Convert map to array and sort by date (most recent first)
    const allWaitingOnItems = Array.from(allWaitingOnItemsMap.values())
      .sort((a, b) => {
        const dateA = new Date(a.forwardedAt).getTime();
        const dateB = new Date(b.forwardedAt).getTime();
        return dateB - dateA;
      });

      return allWaitingOnItems;
}
