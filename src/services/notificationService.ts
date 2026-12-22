import prisma from '../database';
import { sseService } from './sseService';
import { invalidateNotifUnreadForUser } from '../information/cache/tabCache';

export interface CreateNotificationParams {
  userId: string;
  type: string;
  title: string;
  message: string;
  link?: string;
  metadata?: Record<string, any>;
}

/**
 * Create a notification for a user
 */
export const createNotification = async (params: CreateNotificationParams, io?: any) => {
  try {
    const notification = await prisma.notification.create({
      data: {
        userId: params.userId,
        type: params.type,
        title: params.title,
        message: params.message,
        link: params.link || null,
        metadata: params.metadata ? JSON.stringify(params.metadata) : null,
      },
    });

    invalidateNotifUnreadForUser(params.userId);

    // Emit via socket.io if available
    if (io) {
      io.to(`user:${params.userId}`).emit('notification', notification);
    }

    // Emit lightweight SSE notification & badge invalidation events
    sseService.markNotificationEmitted(notification.id);
    const shortMessage =
      params.message && params.message.length > 180
        ? `${params.message.slice(0, 177)}...`
        : params.message || '';
    sseService.emitToUser(params.userId, {
      type: 'notification.created',
      entity: 'notification',
      entityId: notification.id,
      meta: {
        notificationType: params.type,
        title: params.title,
        message: shortMessage,
        link: params.link ?? null,
        taskId: params.metadata?.taskId ?? null,
      },
    });
    sseService.emitToUser(params.userId, {
      type: 'badge.updated',
      entity: 'badge',
    });

    return notification;
  } catch (error) {
    console.error('Error creating notification:', error);
    throw error;
  }
};

/**
 * Create notifications for multiple users
 */
export const createNotificationsForUsers = async (
  userIds: string[],
  params: Omit<CreateNotificationParams, 'userId'>
) => {
  try {
    const notifications = await Promise.all(
      userIds.map((userId) =>
        createNotification({
          ...params,
          userId,
        })
      )
    );

    return notifications;
  } catch (error) {
    console.error('Error creating notifications for users:', error);
    throw error;
  }
};

/**
 * Notification type helpers
 */
export const NotificationTypes = {
  TASK_ASSIGNED: 'task_assigned',
  APPROVAL_REQUIRED: 'approval_required',
  TASK_COMPLETED: 'task_completed',
  COMMENT_ADDED: 'comment_added',
  COMMENT_MENTION: 'comment_mention',
  DOCUMENT_SUBMITTED: 'document_submitted',
  TASK_FORWARDED: 'task_forwarded',
  PERMISSION_GRANTED: 'permission_granted',
  TASK_OVERDUE: 'task_overdue',
  APPROVAL_APPROVED: 'approval_approved',
  APPROVAL_REJECTED: 'approval_rejected',
  REMINDER_DUE: 'reminder_due',
  DUE_DATE_CHANGE_REQUESTED: 'due_date_change_requested',
  DUE_DATE_CHANGE_APPROVED: 'due_date_change_approved',
  DUE_DATE_CHANGE_REJECTED: 'due_date_change_rejected',
  MEETING_INVITATION: 'meeting_invitation',
  MEETING_INVITATION_RESPONSE: 'meeting_invitation_response',
  CALENDAR_SYNC: 'calendar_sync',
  AGENDA_ITEM_ACKNOWLEDGED: 'agenda_item_acknowledged',
  INFO_DESK_PUBLISHED: 'info_desk_published',
  INFO_DESK_REMINDER: 'info_desk_reminder',
} as const;

/**
 * Helper to create task assignment notification
 */
export const notifyTaskAssigned = async (
  assigneeId: string,
  taskId: string,
  taskTitle: string,
  assignedBy: string,
  io?: any
) => {
  return createNotification({
    userId: assigneeId,
    type: NotificationTypes.TASK_ASSIGNED,
    title: 'Task Assigned',
    message: `You've been assigned "${taskTitle}"`,
    link: `/tasks/${taskId}`,
    metadata: { taskId, assignedBy },
  }, io);
};

/**
 * Helper to create approval required notification
 */
export const notifyApprovalRequired = async (
  approverId: string,
  taskId: string,
  taskTitle: string,
  amount?: number,
  io?: any
) => {
  return createNotification({
    userId: approverId,
    type: NotificationTypes.APPROVAL_REQUIRED,
    title: 'Approval Required',
    message: amount
      ? `"${taskTitle}" ($${amount.toLocaleString()}) needs your approval`
      : `"${taskTitle}" needs your approval`,
    link: `/tasks/${taskId}`,
    metadata: { taskId, amount },
  }, io);
};

/**
 * Helper to create comment notification
 */
export const notifyCommentAdded = async (
  userId: string,
  taskId: string,
  taskTitle: string,
  commenterName: string,
  io?: any
) => {
  return createNotification({
    userId,
    type: NotificationTypes.COMMENT_ADDED,
    title: 'New Comment',
    message: `${commenterName} commented on "${taskTitle}"`,
    link: `/tasks/${taskId}`,
    metadata: { taskId },
  }, io);
};

export const notifyCommentMention = async (
  userId: string,
  taskId: string,
  taskTitle: string,
  commenterName: string,
  io?: any
) => {
  return createNotification({
    userId,
    type: NotificationTypes.COMMENT_MENTION,
    title: 'You were mentioned in a comment',
    message: `${commenterName} mentioned you in a comment on task "${taskTitle}"`,
    link: `/tasks/${taskId}`,
    metadata: { taskId, commenterName },
  }, io);
};

/**
 * Helper to create permission granted notification
 */
export const notifyPermissionGranted = async (
  userId: string,
  projectId: string,
  projectName: string,
  role: string,
  grantedBy: string,
  io?: any
) => {
  return createNotification({
    userId,
    type: NotificationTypes.PERMISSION_GRANTED,
    title: 'Access Granted',
    message: `You've been granted ${role} access to "${projectName}"`,
    link: `/workspace?projectId=${projectId}`,
    metadata: { projectId, role, grantedBy },
  }, io);
};

/**
 * Helper to create task completion notification
 */
export const notifyTaskCompleted = async (
  creatorId: string,
  taskId: string,
  taskTitle: string,
  completedBy: string,
  io?: any
) => {
  return createNotification({
    userId: creatorId,
    type: NotificationTypes.TASK_COMPLETED,
    title: 'Task Completed',
    message: `"${taskTitle}" has been completed and approved`,
    link: `/tasks/${taskId}`,
    metadata: { taskId, completedBy },
  }, io);
};

/**
 * Helper to create task approved notification (partial approval)
 */
export const notifyTaskApproved = async (
  taskId: string,
  taskTitle: string,
  approverName: string,
  nextApproverId: string | undefined,
  isComplete: boolean,
  io?: any
) => {
  const notifications = [];
  
  // Notify task creator about approval
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { creatorId: true },
  });
  
  if (task) {
    notifications.push(
      createNotification({
        userId: task.creatorId,
        type: isComplete ? NotificationTypes.TASK_COMPLETED : NotificationTypes.APPROVAL_APPROVED,
        title: isComplete ? 'Task Completed' : 'Task Approved',
        message: isComplete
          ? `"${taskTitle}" has been fully approved and completed`
          : `"${taskTitle}" approved by ${approverName}`,
        link: `/tasks/${taskId}`,
        metadata: { taskId, approverName, isComplete },
      }, io)
    );
  }
  
  // If there's a next approver, notify them
  if (nextApproverId && !isComplete) {
    const taskData = await prisma.task.findUnique({
      where: { id: taskId },
      select: { amount: true },
    });
    notifications.push(
      notifyApprovalRequired(nextApproverId, taskId, taskTitle, taskData?.amount || undefined, io)
    );
  }
  
  return Promise.all(notifications);
};

/**
 * Helper to create task rejected notification
 */
export const notifyTaskRejected = async (
  assigneeId: string,
  taskId: string,
  taskTitle: string,
  rejectedBy: string,
  reason: string | undefined,
  io?: any
) => {
  return createNotification({
    userId: assigneeId,
    type: NotificationTypes.APPROVAL_REJECTED,
    title: 'Task Rejected',
    message: `"${taskTitle}" was rejected by ${rejectedBy}${reason ? `: ${reason}` : ''}`,
    link: `/tasks/${taskId}`,
    metadata: { taskId, rejectedBy, reason },
  }, io);
};

/**
 * Helper to create task forwarded notification
 */
export const notifyTaskForwarded = async (
  toUserId: string,
  taskId: string,
  taskTitle: string,
  forwardedBy: string,
  io?: any
) => {
  return createNotification({
    userId: toUserId,
    type: NotificationTypes.TASK_FORWARDED,
    title: 'Task Forwarded',
    message: `"${taskTitle}" has been forwarded to you by ${forwardedBy}`,
    link: `/tasks/${taskId}`,
    metadata: { taskId, forwardedBy },
  }, io);
};

/**
 * Helper to create status change notification
 */
export const notifyStatusChange = async (
  userId: string,
  taskId: string,
  taskTitle: string,
  oldStatus: string,
  newStatus: string,
  changedBy: string,
  io?: any
) => {
  return createNotification({
    userId,
    type: NotificationTypes.TASK_ASSIGNED, // Reuse or create new type
    title: 'Task Status Changed',
    message: `"${taskTitle}" status changed from ${oldStatus} to ${newStatus} by ${changedBy}`,
    link: `/tasks/${taskId}`,
    metadata: { taskId, oldStatus, newStatus, changedBy },
  }, io);
};

/**
 * Helper to create task overdue notification
 */
export const notifyTaskOverdue = async (
  userId: string,
  taskId: string,
  taskTitle: string,
  io?: any
) => {
  return createNotification({
    userId,
    type: NotificationTypes.TASK_OVERDUE,
    title: 'Task Overdue',
    message: `Task "${taskTitle}" is now overdue`,
    link: `/tasks/${taskId}`,
    metadata: { taskId },
  }, io);
};

/**
 * Emit notification via socket.io (if available)
 */
export const emitNotification = (io: any, userId: string, notification: any) => {
  if (io) {
    io.to(`user:${userId}`).emit('notification', notification);
  }
};

