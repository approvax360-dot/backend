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
    const { comment } = req.body;
    const userId = req.user!.userId;

    const commentTrimmed = typeof comment === 'string' ? comment.trim() : '';
    if (!commentTrimmed) {
      res.status(400).json({ error: 'Comment is required for reminder acknowledgment' });
      return;
    }

    // Get task
    const task = await prisma.task.findUnique({
      where: { id },
      include: {
        assignee: {
          select: {
            id: true,
            name: true
          }
        }
      }
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Verify task has reminder enabled
    if (!task.reminderType || task.reminderType === 'none') {
      res.status(400).json({ error: 'Task does not have reminders enabled' });
      return;
    }

    // Verify reminder was sent (lastReminderSentAt exists)
    if (!task.lastReminderSentAt) {
      res.status(400).json({ error: 'No reminder has been sent yet' });
      return;
    }

    // Check if already acknowledged
    if (task.reminderAcknowledgedAt) {
      res.status(400).json({ error: 'Reminder already acknowledged' });
      return;
    }

    // Verify user is the assignee
    if (task.assigneeId !== userId) {
      res.status(403).json({ error: 'Only the task assignee can acknowledge reminders' });
      return;
    }

    // Create acknowledgment record
    await prisma.reminderAcknowledgment.create({
      data: {
        taskId: id,
        userId: userId,
        reminderSentAt: task.lastReminderSentAt || new Date(),
        acknowledgedAt: new Date(),
        comment: commentTrimmed
      }
    });

    // Update task
    await prisma.task.update({
      where: { id },
      data: {
        reminderAcknowledgedAt: new Date()
      }
    });

    // Create activity log
    await prisma.taskActivity.create({
      data: {
        taskId: id,
        userId: userId,
        action: 'reminder_acknowledged',
        description: `Reminder acknowledged: ${commentTrimmed}`,
        fieldName: 'reminder',
        oldValue: 'pending',
        newValue: 'acknowledged'
      }
    });

    res.json({ 
      success: true,
      message: 'Reminder acknowledged successfully'
    });
  } catch (error: any) {
    console.error('Acknowledge reminder error:', error);
    res.status(500).json({ error: 'Failed to acknowledge reminder', details: error.message });
  }
};

/**
 * Get reminder history for a task
 */
export const getReminderHistory = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    // Verify task exists
    const task = await prisma.task.findUnique({
      where: { id },
      select: { id: true }
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Get all acknowledgments
    const acknowledgments = await prisma.reminderAcknowledgment.findMany({
      where: { taskId: id },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true
          }
        }
      },
      orderBy: { acknowledgedAt: 'desc' }
    });

    res.json(acknowledgments);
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



