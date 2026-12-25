import prisma from '../database';
import { Task, TaskNode, TaskApprover, ApprovalTemplate } from '@prisma/client';
import {
  notifyApprovalRequired,
  notifyTaskCompleted,
} from './notificationService';
import { recordMomentumSignal, MomentumSignalTypes } from './momentumService';
import { isMomentumV2Active } from './momentumConfigService';
import { onMomentumApprovalDecision } from './momentumEvents';

/**
 * Match an approval template based on conditionJson
 * Conditions: { department?: string, amount_min?: number }
 */
export const matchTemplate = async (
  task: Task & { department: { name: string } | null }
): Promise<ApprovalTemplate | null> => {
  const templates = await prisma.approvalTemplate.findMany({
    where: { isActive: true },
    include: { stages: { orderBy: { levelOrder: 'asc' } } },
  });

  for (const template of templates) {
    let conditionJson: any = {};
    try {
      conditionJson = JSON.parse(template.conditionJson || '{}');
    } catch {
      continue;
    }

    // Check department match
    if (conditionJson.department) {
      if (!task.department || task.department.name !== conditionJson.department) {
        continue;
      }
    }

    // Check amount_min match
    if (conditionJson.amount_min !== undefined) {
      if (!task.amount || task.amount < conditionJson.amount_min) {
        continue;
      }
    }

    // If we get here, template matches
    return template;
  }

  return null;
};

/**
 * Build backward queue from forward path (for 360 approval)
 * Deduplicates users, reverses order, excludes current completer
 * 
 * Forward path: Creator → User1 → User2 → Assignee
 * Backward path (for approval): Assignee → User2 → User1 → Creator
 * After excluding completer: [User2, User1, Creator]
 */
export const buildBackwardQueue = async (
  taskId: string,
  excludeUserId: string
): Promise<string[]> => {
  // Get task to include creator and current assignee
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { creatorId: true, assigneeId: true },
  });

  if (!task) {
    return [];
  }

  const nodes = await prisma.taskNode.findMany({
    where: { taskId },
    orderBy: { forwardedAt: 'asc' },
    include: {
      fromUser: true,
      toUser: true,
    },
  });

  // Build forward path array preserving order (for deduplication while maintaining sequence)
  const forwardPath: string[] = [];
  const seen = new Set<string>();
  
  // Add creator first if task exists (creator is the starting point)
  if (task.creatorId && !seen.has(task.creatorId)) {
    forwardPath.push(task.creatorId);
    seen.add(task.creatorId);
  }

  // Each forward node records from → to. Include BOTH so intermediate forwarders
  // (e.g. A assigns B, B forwards to C) appear in the chain — not only creator + last hop.
  for (const node of nodes) {
    if (node.fromUserId !== excludeUserId && !seen.has(node.fromUserId)) {
      forwardPath.push(node.fromUserId);
      seen.add(node.fromUserId);
    }
    if (node.toUserId !== excludeUserId && !seen.has(node.toUserId)) {
      forwardPath.push(node.toUserId);
      seen.add(node.toUserId);
    }
  }

  // Add current assignee as the last person in forward path (if not already included)
  // The assignee is the person who completed the task and is submitting for approval
  if (task.assigneeId && task.assigneeId !== excludeUserId && !seen.has(task.assigneeId)) {
    forwardPath.push(task.assigneeId);
    seen.add(task.assigneeId);
  }

  // If no nodes exist but we have a creator, ensure creator is included
  if (nodes.length === 0 && task.creatorId && task.creatorId !== excludeUserId) {
    if (!seen.has(task.creatorId)) {
      forwardPath.push(task.creatorId);
    }
  }

  // Reverse to get backward path (last forward becomes first approver)
  // Forward: [Creator, User1, User2, Assignee]
  // Backward: [Assignee, User2, User1, Creator]
  const backwardPath = forwardPath.reverse();

  // IMPORTANT: Ensure creator is always LAST in approval chain
  // If creator is not at the end, move it there
  if (task.creatorId && task.creatorId !== excludeUserId) {
    const creatorIndex = backwardPath.indexOf(task.creatorId);
    if (creatorIndex !== -1 && creatorIndex !== backwardPath.length - 1) {
      // Remove creator from current position
      backwardPath.splice(creatorIndex, 1);
      // Add creator at the end (last approver)
      backwardPath.push(task.creatorId);
    } else if (creatorIndex === -1) {
      // Creator not found, add it at the end
      backwardPath.push(task.creatorId);
    }
  }

  return backwardPath;
};

/**
 * Generate TaskApprover entries from template stages
 */
export const generateTaskApproversFromTemplate = async (
  taskId: string,
  template: ApprovalTemplate & { stages: any[] }
): Promise<TaskApprover[]> => {
  // Check if approvers already exist to prevent duplicates
  const existingApprovers = await prisma.taskApprover.findMany({
    where: { taskId },
    orderBy: { levelOrder: 'asc' },
  });
  
  if (existingApprovers.length > 0) {
    return existingApprovers; // Return existing instead of creating duplicates
  }
  
  const approvers: TaskApprover[] = [];

  for (const stage of template.stages) {
    let approverUserId: string | null = null;

    // Resolve approver based on type
    if (stage.approverType === 'user') {
      approverUserId = stage.approverValue;
    } else if (stage.approverType === 'role') {
      // Find user with matching role
      const user = await prisma.user.findFirst({
        where: { role: stage.approverValue, active: true },
      });
      if (user) approverUserId = user.id;
    } else if (stage.approverType === 'dynamic_role') {
      // Handle dynamic roles like 'HOD'
      if (stage.approverValue === 'HOD') {
        // Get task's department HOD - use select to exclude subtasksReviewedAt
        const task = await prisma.task.findUnique({
          where: { id: taskId },
          select: {
            id: true,
            departmentId: true,
            // Exclude subtasksReviewedAt - not needed here
            department: true,
          },
        });
        if (task?.departmentId) {
          const hod = await prisma.user.findFirst({
            where: {
              departmentId: task.departmentId,
              role: 'hod',
              active: true,
            },
          });
          if (hod) approverUserId = hod.id;
        }
      } else if (stage.approverValue === 'CFO') {
        const cfo = await prisma.user.findFirst({
          where: { role: 'cfo', active: true },
        });
        if (cfo) approverUserId = cfo.id;
      }
    }

    if (approverUserId) {
      const approver = await prisma.taskApprover.create({
        data: {
          taskId,
          levelOrder: stage.levelOrder,
          approverUserId,
          status: 'pending',
        },
      });
      approvers.push(approver);
    }
  }

  return approvers;
};

/**
 * Generate TaskApprover entries for 360 approval
 */
export const generateTaskApprovers360 = async (
  taskId: string,
  excludeUserId: string
): Promise<TaskApprover[]> => {
  // Build the expected backward queue
  const expectedUserIds = await buildBackwardQueue(taskId, excludeUserId);
  
  // Check if approvers already exist
  const existingApprovers = await prisma.taskApprover.findMany({
    where: { taskId },
    orderBy: { levelOrder: 'asc' },
  });
  
  // Check if existing approvers match the expected queue
  // If forward path has changed (e.g., task was forwarded again), regenerate approvers
  if (existingApprovers.length > 0) {
    const existingUserIds = existingApprovers.map(a => a.approverUserId);
    const expectedUserIdsSet = new Set(expectedUserIds);
    const existingUserIdsSet = new Set(existingUserIds);
    
    // Check if sets match (same users in same order)
    const setsMatch = expectedUserIds.length === existingUserIds.length &&
      expectedUserIds.every((id, index) => id === existingUserIds[index]);
    
    if (setsMatch) {
      // Approvers match expected queue, return existing
      return existingApprovers;
    } else {
      // Forward path has changed, delete old approvers and regenerate
      await prisma.taskApprover.deleteMany({
        where: { taskId },
      });
    }
  }
  
  // Generate new approvers from backward queue
  const approvers: TaskApprover[] = [];

  for (let i = 0; i < expectedUserIds.length; i++) {
    const approver = await prisma.taskApprover.create({
      data: {
        taskId,
        levelOrder: i + 1,
        approverUserId: expectedUserIds[i],
        status: 'pending',
      },
    });
    approvers.push(approver);
  }

  return approvers;
};

/**
 * Process task completion and trigger approval engine
 */
export const processTaskCompletion = async (
  taskId: string,
  completerUserId: string,
  io?: any
): Promise<{ success: boolean; error?: string; approvers: TaskApprover[] }> => {
  // Use select to exclude subtasksReviewedAt (stored as string in MongoDB)
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      id: true,
      status: true,
      approvalType: true,
      approvalTemplateId: true,
      // Exclude subtasksReviewedAt - not needed for approval processing
      department: true,
      approvalTemplate: { include: { stages: { orderBy: { levelOrder: 'asc' } } } },
    },
  });

  if (!task) {
    return { success: false, error: 'Task not found', approvers: [] };
  }

  if (task.status === 'completed') {
    return { success: false, error: 'Task already completed', approvers: [] };
  }

  let approvers: TaskApprover[] = [];

  // Check if task was resubmitted after "Suggest Changes"
  // Find approver with changes_requested status
  const changesRequestedApprover = await prisma.taskApprover.findFirst({
    where: {
      taskId,
      status: 'changes_requested',
    },
    orderBy: { actionAt: 'desc' }, // Get most recent
  });

  if (changesRequestedApprover) {
    // Task was resubmitted after "Suggest Changes" - route directly to that approver
    // Reset only this approver to pending, skip others
    await prisma.taskApprover.update({
      where: { id: changesRequestedApprover.id },
      data: { status: 'pending' },
    });
    approvers = [changesRequestedApprover];
  } else {
    // Normal flow - generate approvers based on approval type
    if (task.approvalType === '360') {
      // Build backward queue from forward path
      approvers = await generateTaskApprovers360(taskId, completerUserId);
      if (approvers.length === 0) {
        return { success: false, error: 'No approvers found in forward path', approvers: [] };
      }
    } else if (task.approvalType === 'specific') {
      // Require pre-existing manual approver entries
      const existingApprovers = await prisma.taskApprover.findMany({
        where: { taskId },
        orderBy: { levelOrder: 'asc' },
      });
      if (existingApprovers.length === 0) {
        return { success: false, error: 'No manual approvers specified', approvers: [] };
      }
      // A rejection keeps the chain but marks the acting approver rejected.
      // Put that approver back in the queue so the next cycle can reach them.
      const rejectedIds = existingApprovers
        .filter((approver) => approver.status === 'rejected')
        .map((approver) => approver.id);
      if (rejectedIds.length > 0) {
        await prisma.taskApprover.updateMany({
          where: { id: { in: rejectedIds } },
          data: { status: 'pending', actionAt: null },
        });
        approvers = await prisma.taskApprover.findMany({
          where: { taskId },
          orderBy: { levelOrder: 'asc' },
        });
      } else {
        approvers = existingApprovers;
      }
    } else if (task.approvalType === 'predefined') {
      // Match template and populate approvers
      if (!task.approvalTemplateId) {
        // Try to match by conditions
        const matchedTemplate = await matchTemplate(task as any);
        if (!matchedTemplate) {
          return { success: false, error: 'No matching approval template found', approvers: [] };
        }
        approvers = await generateTaskApproversFromTemplate(taskId, matchedTemplate as any);
      } else if (task.approvalTemplate) {
        approvers = await generateTaskApproversFromTemplate(taskId, task.approvalTemplate as any);
      } else {
        return { success: false, error: 'Approval template not found', approvers: [] };
      }
    }
  }

  // Update task status
  await prisma.task.update({
    where: { id: taskId },
    data: { status: 'pending_approval' },
  });

  // Send notifications to all approvers
  if (approvers.length > 0) {
    try {
      const task = await prisma.task.findUnique({
        where: { id: taskId },
        select: { title: true, amount: true },
      });
      
      await Promise.all(
        approvers.map((approver) =>
          notifyApprovalRequired(
            approver.approverUserId,
            taskId,
            task?.title || 'Task',
            task?.amount || undefined,
            io
          )
        )
      );
    } catch (error) {
      console.error('Failed to send approval notifications:', error);
      // Don't fail the operation if notifications fail
    }
  }

  return { success: true, approvers };
};

/**
 * Process approval action
 */
export const processApproval = async (
  taskId: string,
  approverUserId: string,
  io?: any
): Promise<{
  success: boolean;
  error?: string;
  isComplete: boolean;
  levelOrder?: number;
  previousStatus?: string;
}> => {
  // Use select to exclude subtasksReviewedAt (stored as string in MongoDB)
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      id: true,
      status: true,
      // Exclude subtasksReviewedAt - not needed for approval processing
      approvers: { orderBy: { levelOrder: 'asc' } },
    },
  });

  if (!task) {
    return { success: false, error: 'Task not found', isComplete: false };
  }

  // Find current pending approver for this user
  const currentApprover = task.approvers.find(
    (a) => a.approverUserId === approverUserId && a.status === 'pending'
  );

  if (!currentApprover) {
    return { success: false, error: 'No pending approval found for this user', isComplete: false };
  }

  // Check if all previous levels are approved
  const previousApprovers = task.approvers.filter(
    (a) => a.levelOrder < currentApprover.levelOrder
  );
  const allPreviousApproved = previousApprovers.every((a) => a.status === 'approved');

  if (!allPreviousApproved && previousApprovers.length > 0) {
    return {
      success: false,
      error: 'Previous approval levels must be completed first',
      isComplete: false,
    };
  }

  // Mark this approver as approved
  await prisma.taskApprover.update({
    where: { id: currentApprover.id },
    data: {
      status: 'approved',
      actionAt: new Date(),
    },
  });

  // Check if this was the last approver
  // After marking current as approved, check if there are any remaining pending approvers
  const remainingApprovers = task.approvers.filter(
    (a) => a.status === 'pending' && a.id !== currentApprover.id
  );
  const isComplete = remainingApprovers.length === 0; // No more pending approvers

  if (isComplete) {
    // Mark task as completed (was "approved")
    await prisma.task.update({
      where: { id: taskId },
      data: { status: 'completed' },
    });

    // Momentum signal + creator notification are fire-and-forget: they are not
    // needed for the API response, and the socket emit/notification writes are
    // the bulk of the latency. Run them after the response is sent.
    setImmediate(async () => {
      try {
        const taskData = await prisma.task.findUnique({
          where: { id: taskId },
          select: {
            id: true,
            title: true,
            creatorId: true,
            organizationId: true,
            creator: { select: { id: true, name: true } },
          },
        });

        const approver = await prisma.user.findUnique({
          where: { id: approverUserId },
          select: { name: true, organizationId: true },
        });

        // Prefer task tenant; fall back to approver org so legacy signals are never unscoped.
        const orgId =
          taskData?.organizationId ?? approver?.organizationId ?? null;

        if (orgId && (await isMomentumV2Active(orgId))) {
          await onMomentumApprovalDecision({
            taskId,
            organizationId: orgId,
            approverUserId,
            taskApproverId: currentApprover.id,
            decisionKind: 'approved',
            hasReason: true,
            isFinalCompletion: true,
          });
        } else {
          await recordMomentumSignal({
            userId: approverUserId,
            organizationId: orgId,
            signalType: MomentumSignalTypes.TASK_COMPLETED,
            sourceType: 'task',
            sourceId: taskId,
          });
        }

        if (taskData && taskData.creator) {
          await notifyTaskCompleted(
            taskData.creatorId,
            taskId,
            taskData.title,
            approver?.name || 'Approver',
            io
          );
        }
      } catch (error) {
        console.error('Failed to send completion notification:', error);
      }
    });
  } else {
    // Intermediate approval — SLA only under v2
    setImmediate(async () => {
      try {
        const taskOrg = await prisma.task.findUnique({
          where: { id: taskId },
          select: { organizationId: true },
        });
        if (taskOrg?.organizationId && (await isMomentumV2Active(taskOrg.organizationId))) {
          await onMomentumApprovalDecision({
            taskId,
            organizationId: taskOrg.organizationId,
            approverUserId,
            taskApproverId: currentApprover.id,
            decisionKind: 'approved',
            hasReason: true,
            isFinalCompletion: false,
          });
        }
      } catch (error) {
        console.error('[Momentum] Intermediate approval event failed:', error);
      }
    });

    // Notify next approver — fire-and-forget, deferred off the response path.
    setImmediate(async () => {
      try {
        const nextApprover = task.approvers.find(
          (a) => a.status === 'pending' && a.levelOrder > currentApprover.levelOrder
        );

        if (nextApprover) {
          const taskData = await prisma.task.findUnique({
            where: { id: taskId },
            select: { title: true, amount: true },
          });

          await notifyApprovalRequired(
            nextApprover.approverUserId,
            taskId,
            taskData?.title || 'Task',
            taskData?.amount || undefined,
            io
          );
        }
      } catch (error) {
        console.error('Failed to send next approver notification:', error);
      }
    });
  }

  return { success: true, isComplete, levelOrder: currentApprover.levelOrder, previousStatus: task.status };
};

/**
 * Process rejection action
 */
export const processRejection = async (
  taskId: string,
  approverUserId: string,
  forwardToUserId?: string,
  rejectionReason?: string,
  rejectionType: 'reject' | 'suggest_changes' = 'reject',
  io?: any
): Promise<{ success: boolean; error?: string }> => {
  // Use select to exclude subtasksReviewedAt (stored as string in MongoDB)
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      id: true,
      assigneeId: true,
      creatorId: true,
      approvalType: true,
      // Exclude subtasksReviewedAt - not needed for rejection processing
      approvers: true,
    },
  });

  if (!task) {
    return { success: false, error: 'Task not found' };
  }

  // Find current pending approver
  const currentApprover = task.approvers.find(
    (a) => a.approverUserId === approverUserId && a.status === 'pending'
  );

  if (!currentApprover) {
    return { success: false, error: 'No pending approval found for this user' };
  }

  // Determine who to forward back to (the assignee who submitted)
  const targetUserId = forwardToUserId || task.assigneeId || task.creatorId;
  if (!targetUserId) {
    return { success: false, error: 'No target user found for rejection' };
  }

  // Get user information for activity logs
  const approver = await prisma.user.findUnique({
    where: { id: approverUserId },
    select: { name: true, email: true },
  });
  
  const targetUser = await prisma.user.findUnique({
    where: { id: targetUserId },
    select: { name: true, email: true },
  });

  if (rejectionType === 'reject') {
    // REJECT: record the decision, then restart the approval cycle.
    await prisma.taskApprover.update({
      where: { id: currentApprover.id },
      data: {
        status: 'rejected',
        actionAt: new Date(),
      },
    });

    // 360 and predefined approvers are rebuilt on the next submission.
    // Specific approvers are the configured chain itself — deleting them makes
    // the task look like it has no approver and blocks the next submission.
    if (task.approvalType !== 'specific') {
      await prisma.taskApprover.deleteMany({
        where: { taskId },
      });
    }

    // Update task - status should be 'rejected', not 'open'
    await prisma.task.update({
      where: { id: taskId },
      data: {
        assigneeId: targetUserId,
        status: 'rejected', // Changed from 'open' to 'rejected'
        requiresResubmission: true,
        rejectionReason: rejectionReason || null,
      },
    });

    // Create comprehensive activity log for rejection
    await prisma.taskActivity.create({
      data: {
        taskId,
        userId: approverUserId,
        action: 'rejected',
        fieldName: 'status',
        oldValue: 'pending_approval',
        newValue: 'rejected',
        description: `Task REJECTED by ${approver?.name || 'Unknown'} (${approver?.email || 'N/A'}) and sent back to ${targetUser?.name || 'Unknown'}${rejectionReason ? `. Reason: "${rejectionReason}"` : '. No reason provided.'}`,
      },
    });
  } else {
    // SUGGEST CHANGES: Keep all approvals, mark current as changes_requested
    await prisma.taskApprover.update({
      where: { id: currentApprover.id },
      data: {
        status: 'changes_requested',
        actionAt: new Date(),
      },
    });

    // Update task - status should be 'changes_requested', not 'open'
    await prisma.task.update({
      where: { id: taskId },
      data: {
        assigneeId: targetUserId,
        status: 'changes_requested', // Changed from 'open' to 'changes_requested'
        requiresResubmission: true,
        rejectionReason: rejectionReason || null,
      },
    });

    // Create comprehensive activity log for changes requested
    await prisma.taskActivity.create({
      data: {
        taskId,
        userId: approverUserId,
        action: 'changes_requested',
        fieldName: 'status',
        oldValue: 'pending_approval',
        newValue: 'changes_requested',
        description: `CHANGES REQUESTED by ${approver?.name || 'Unknown'} (${approver?.email || 'N/A'}) and sent back to ${targetUser?.name || 'Unknown'}${rejectionReason ? `. Changes needed: "${rejectionReason}"` : '. No specific changes mentioned.'}`,
      },
    });
  }

  // Create forward node back to assignee
  await prisma.taskNode.create({
    data: {
      taskId,
      fromUserId: approverUserId,
      toUserId: targetUserId,
    },
  });

  // Send notification to assignee/creator
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { title: true, organizationId: true },
    });
    
    const approver = await prisma.user.findUnique({
      where: { id: approverUserId },
      select: { name: true },
    });

    if (targetUserId && task) {
      const { notifyTaskRejected } = await import('./notificationService');
      await notifyTaskRejected(
        targetUserId,
        taskId,
        task.title,
        approver?.name || 'Approver',
        rejectionReason,
        io
      );
    }

    // v2: SLA credit for a legitimate reject / suggest-changes decision
    if (task?.organizationId && (await isMomentumV2Active(task.organizationId))) {
      setImmediate(() => {
        void onMomentumApprovalDecision({
          taskId,
          organizationId: task.organizationId,
          approverUserId,
          taskApproverId: currentApprover.id,
          decisionKind: rejectionType === 'reject' ? 'rejected' : 'changes_requested',
          hasReason: Boolean(rejectionReason && String(rejectionReason).trim()),
          isFinalCompletion: false,
        });
      });
    }
  } catch (error) {
    console.error('Failed to send rejection notification:', error);
  }

  return { success: true };
};

