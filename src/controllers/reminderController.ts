import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { calculateNextReminderDate, initializeReminder } from '../services/reminderService';

/**
 * Acknowledge a reminder for a task
 */
export const acknowledgeReminder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { comment, reminderInstanceId } = req.body;
    const userId = req.user!.userId;

    const commentTrimmed = typeof comment === 'string' ? comment.trim() : '';
    if (!commentTrimmed) {
      res.status(400).json({ error: 'Comment is required for reminder acknowledgment' });
      return;
    }

    const task = await prisma.task.findUnique({
      where: { id },
      include: {
        assignee: {
          select: { id: true, name: true }
        }
      }
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    if (!task.reminderType || task.reminderType === 'none') {
      res.status(400).json({ error: 'Task does not have reminders enabled' });
      return;
    }

    if (!task.lastReminderSentAt) {
      res.status(400).json({ error: 'No reminder has been sent yet' });
      return;
    }

    if (task.assigneeId !== userId) {
      res.status(403).json({ error: 'Only the task assignee can acknowledge reminders' });
      return;
    }

    // Acknowledge a specific pending instance when provided; otherwise fallback
    // to the latest pending instance for backward compatibility.
    let pendingInstance: any = null;
    if (typeof reminderInstanceId === 'string' && reminderInstanceId.trim()) {
      pendingInstance = await (prisma as any).reminderInstance.findFirst({
        where: {
          id: reminderInstanceId.trim(),
          taskId: id,
          status: 'pending',
          sentToUserId: userId,
        },
      });
      if (!pendingInstance) {
        res.status(404).json({ error: 'Pending reminder instance not found' });
        return;
      }
    } else {
      pendingInstance = await (prisma as any).reminderInstance.findFirst({
        where: { taskId: id, status: 'pending', sentToUserId: userId },
        orderBy: { sentAt: 'desc' },
      });
    }

    if (!pendingInstance) {
      res.status(400).json({ error: 'No pending reminder instance to acknowledge' });
      return;
    }

    const reminderNum = pendingInstance?.reminderNumber || task.reminderCount || 0;

    // Create a Comment so the acknowledgment appears in the task's comment thread
    const taskComment = await prisma.comment.create({
      data: {
        taskId: id,
        userId,
        content: `[Reminder #${reminderNum} Acknowledged] ${commentTrimmed}`,
      },
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
    });

    // Create acknowledgment record (legacy)
    await prisma.reminderAcknowledgment.create({
      data: {
        taskId: id,
        userId,
        reminderSentAt: pendingInstance.sentAt || task.lastReminderSentAt || new Date(),
        acknowledgedAt: new Date(),
        comment: commentTrimmed,
      },
    });

    // Mark the ReminderInstance as acknowledged
    await (prisma as any).reminderInstance.update({
      where: { id: pendingInstance.id },
      data: {
        status: 'acknowledged',
        acknowledgedAt: new Date(),
        acknowledgedById: userId,
        acknowledgmentComment: commentTrimmed,
        commentId: taskComment.id,
      },
    });

    // Update task
    await prisma.task.update({
      where: { id },
      data: { reminderAcknowledgedAt: new Date() },
    });

    // Create activity log
    await prisma.taskActivity.create({
      data: {
        taskId: id,
        userId,
        action: 'reminder_acknowledged',
        description: `Reminder #${reminderNum} acknowledged: ${commentTrimmed}`,
        fieldName: 'reminder',
        oldValue: 'pending',
        newValue: 'acknowledged',
      },
    });

    // Notify task creator about the acknowledgment
    try {
      if (task.creatorId && task.creatorId !== userId) {
        const io = req.app.get('io');
        const { createNotification } = await import('../services/notificationService');
        await createNotification({
          userId: task.creatorId,
          type: 'reminder_acknowledged',
          title: 'Reminder Acknowledged',
          message: `${task.assignee?.name || 'Assignee'} acknowledged reminder #${reminderNum} for "${task.title}": ${commentTrimmed}`,
          link: `/tasks/${id}`,
          metadata: { taskId: id, acknowledgedBy: userId, reminderNumber: reminderNum },
        }, io);
      }
    } catch (notifError) {
      console.error('[Reminder] Failed to notify creator:', notifError);
    }

    res.json({
      success: true,
      message: 'Reminder acknowledged successfully',
      comment: taskComment,
      reminderInstanceId: pendingInstance.id,
      reminderNumber: reminderNum,
    });
  } catch (error: any) {
    console.error('Acknowledge reminder error:', error);
    res.status(500).json({ error: 'Failed to acknowledge reminder', details: error.message });
  }
};

/**
 * Get reminder history for a task (includes all instances with their statuses)
 */
export const getReminderHistory = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const task = await prisma.task.findUnique({
      where: { id },
      select: { id: true },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Get reminder instances (new model)
    const instances = await (prisma as any).reminderInstance.findMany({
      where: { taskId: id },
      include: {
        sentToUser: { select: { id: true, name: true, email: true } },
        acknowledgedBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: { sentAt: 'desc' },
    });

    // Also get legacy acknowledgments for older data
    const acknowledgments = await prisma.reminderAcknowledgment.findMany({
      where: { taskId: id },
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
      orderBy: { acknowledgedAt: 'desc' },
    });

    res.json({ instances, acknowledgments });
  } catch (error: any) {
    console.error('Get reminder history error:', error);
    res.status(500).json({ error: 'Failed to fetch reminder history', details: error.message });
  }
};

/**
 * Update reminder settings for a task
 */
export const updateReminderSettings = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { 
      reminderType, 
      reminderFrequency, 
      reminderRule,
      reminderStartDate, 
      reminderEndDate 
    } = req.body;
    const userId = req.user!.userId;

    // Get task
    const task = await prisma.task.findUnique({
      where: { id }
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Verify user has permission (creator or admin)
    if (task.creatorId !== userId) {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { role: true }
      });
      if (user?.role !== 'admin') {
        res.status(403).json({ error: 'Only task creator or admin can update reminder settings' });
        return;
      }
    }

    // Validate reminder type
    if (reminderType && !['none', 'daily', 'weekly', 'biweekly', 'monthly'].includes(reminderType)) {
      res.status(400).json({ error: 'Invalid reminder type' });
      return;
    }

    // Ensure reminder and recurrence are mutually exclusive
    if (reminderType && reminderType !== 'none' && task.recurrenceType && task.recurrenceType !== 'none') {
      res.status(400).json({ error: 'Task cannot have both recurrence and reminder. Disable recurrence first.' });
      return;
    }

    // Prepare update data
    const updateData: any = {};

    if (reminderType !== undefined) {
      if (reminderType === 'none') {
        // Disable reminders
        updateData.reminderType = 'none';
        updateData.reminderFrequency = 1;
        updateData.reminderStartDate = null;
        updateData.reminderEndDate = null;
        updateData.nextReminderDate = null;
        updateData.lastReminderSentAt = null;
        updateData.reminderAcknowledgedAt = null;
        updateData.reminderCount = 0;
      } else {
        updateData.reminderType = reminderType;
      }
    }

    if (reminderFrequency !== undefined) {
      updateData.reminderFrequency = Math.max(1, parseInt(reminderFrequency) || 1);
    }

    if (reminderRule !== undefined) {
      updateData.reminderRule = reminderRule ? (typeof reminderRule === 'string' ? reminderRule : JSON.stringify(reminderRule)) : null;
    }

    if (reminderStartDate !== undefined) {
      updateData.reminderStartDate = reminderStartDate ? new Date(reminderStartDate) : null;
    }

    if (reminderEndDate !== undefined) {
      updateData.reminderEndDate = reminderEndDate ? new Date(reminderEndDate) : null;
    }

    // Calculate next reminder date if reminder is being enabled/updated
    if (updateData.reminderType && updateData.reminderType !== 'none') {
      const startDate = updateData.reminderStartDate || task.reminderStartDate || task.startDate || new Date();
      const endDate = updateData.reminderEndDate || task.reminderEndDate || task.dueDate;
      const frequency = updateData.reminderFrequency || task.reminderFrequency || 1;
      const rule = updateData.reminderRule || task.reminderRule || null;

      updateData.nextReminderDate = await initializeReminder(
        id,
        updateData.reminderType,
        frequency,
        startDate ? new Date(startDate) : null,
        endDate ? new Date(endDate) : null,
        rule
      );
    }

    // Update task
    const updatedTask = await prisma.task.update({
      where: { id },
      data: updateData,
      include: {
        assignee: {
          select: {
            id: true,
            name: true,
            email: true
          }
        }
      }
    });

    // Create activity log
    await prisma.taskActivity.create({
      data: {
        taskId: id,
        userId: userId,
        action: 'reminder_settings_updated',
        description: `Reminder settings updated: ${reminderType || task.reminderType}`,
        fieldName: 'reminder',
        oldValue: JSON.stringify({
          type: task.reminderType,
          frequency: task.reminderFrequency
        }),
        newValue: JSON.stringify({
          type: updatedTask.reminderType,
          frequency: updatedTask.reminderFrequency
        })
      }
    });

    res.json(updatedTask);
  } catch (error: any) {
    console.error('Update reminder settings error:', error);
    res.status(500).json({ error: 'Failed to update reminder settings', details: error.message });
  }
};



