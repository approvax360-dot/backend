import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { isBefore } from 'date-fns';
import { calculateNextReminderDate, initializeReminder, ReminderRule, processReminders } from '../services/reminderService';

/**
 * Acknowledge a reminder for a task
 */
export const acknowledgeReminder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { comment } = req.body;
    const userId = req.user!.userId;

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

    // Verify reminder is due
    if (!task.nextReminderDate || new Date(task.nextReminderDate) > new Date()) {
      res.status(400).json({ error: 'No reminder is currently due' });
      return;
    }

    // Verify user is the assignee
    if (task.assigneeId !== userId) {
      res.status(403).json({ error: 'Only the task assignee can acknowledge reminders' });
      return;
    }

    // Check if already acknowledged
    if (task.reminderAcknowledgedAt) {
      res.status(400).json({ error: 'Reminder already acknowledged' });
      return;
    }

    // Create acknowledgment record
    const acknowledgedAt = new Date();
    await prisma.reminderAcknowledgment.create({
      data: {
        taskId: id,
        userId: userId,
        reminderSentAt: task.lastReminderSentAt || new Date(),
        acknowledgedAt: acknowledgedAt,
        comment: comment?.trim() || null
      }
    });

    // Calculate next reminder date from acknowledgment time
    let parsedReminderRule: ReminderRule | null = null;
    if (task.reminderRule) {
      try {
        parsedReminderRule = typeof task.reminderRule === 'string' 
          ? JSON.parse(task.reminderRule) 
          : task.reminderRule;
      } catch (e) {
        console.error('Failed to parse reminderRule:', e);
      }
    }

    const nextReminderDate = calculateNextReminderDate(
      task.reminderType!,
      task.reminderFrequency || 1,
      acknowledgedAt, // Calculate from acknowledgment time
      parsedReminderRule
    );

    // Check if next reminder date exceeds end date
    let finalNextReminderDate = nextReminderDate;
    if (task.reminderEndDate && isBefore(task.reminderEndDate, nextReminderDate)) {
      finalNextReminderDate = null as any; // No more reminders
    }

    // Update task: set acknowledgment timestamp, calculate next reminder
    // The reminderAcknowledgedAt will be reset to null when processReminders sends the next reminder
    await prisma.task.update({
      where: { id },
      data: {
        reminderAcknowledgedAt: acknowledgedAt, // Track when this reminder was acknowledged
        nextReminderDate: finalNextReminderDate, // Schedule next reminder from acknowledgment time
      }
    });

    // Create activity log
    await prisma.taskActivity.create({
      data: {
        taskId: id,
        userId: userId,
        action: 'reminder_acknowledged',
        description: `Reminder acknowledged${comment ? `: ${comment}` : ''}`,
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
      reminderStartDate, 
      reminderEndDate,
      reminderRule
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

    if (reminderStartDate !== undefined) {
      updateData.reminderStartDate = reminderStartDate ? new Date(reminderStartDate) : null;
    }

    if (reminderEndDate !== undefined) {
      updateData.reminderEndDate = reminderEndDate ? new Date(reminderEndDate) : null;
    }

    // Parse reminderRule if provided
    let parsedReminderRule: ReminderRule | null = null;
    if (reminderRule !== undefined) {
      if (reminderRule === null || reminderRule === '') {
        parsedReminderRule = null;
      } else {
        try {
          parsedReminderRule = typeof reminderRule === 'string' 
            ? JSON.parse(reminderRule) 
            : reminderRule;
        } catch (e) {
          console.error('Failed to parse reminderRule:', e);
          res.status(400).json({ error: 'Invalid reminderRule format' });
          return;
        }
      }
    }

    // Calculate next reminder date if reminder is being enabled/updated
    if (updateData.reminderType && updateData.reminderType !== 'none') {
      const startDate = updateData.reminderStartDate || task.reminderStartDate || task.startDate || new Date();
      const endDate = updateData.reminderEndDate || task.reminderEndDate || task.dueDate;
      const frequency = updateData.reminderFrequency || task.reminderFrequency || 1;
      
      // Use parsed reminderRule if provided, otherwise try to parse existing one
      let ruleToUse = parsedReminderRule;
      if (ruleToUse === null && task.reminderRule) {
        try {
          ruleToUse = typeof task.reminderRule === 'string' 
            ? JSON.parse(task.reminderRule) 
            : task.reminderRule;
        } catch (e) {
          console.error('Failed to parse existing reminderRule:', e);
        }
      }

      // Persist defaults so cron filtering works reliably
      if (!updateData.reminderStartDate) {
        updateData.reminderStartDate = startDate ? new Date(startDate) : new Date();
      }
      if (!updateData.reminderEndDate && endDate) {
        updateData.reminderEndDate = new Date(endDate);
      }

      updateData.nextReminderDate = await initializeReminder(
        id,
        updateData.reminderType,
        frequency,
        startDate ? new Date(startDate) : null,
        endDate ? new Date(endDate) : null,
        ruleToUse
      );
    }

    // Add reminderRule to updateData if provided
    if (reminderRule !== undefined) {
      updateData.reminderRule = parsedReminderRule 
        ? JSON.stringify(parsedReminderRule) 
        : null;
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

/**
 * Test endpoint to manually trigger reminder processing
 */
export const testReminders = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const now = new Date();
    console.log('[Test Reminders] Manual trigger started at:', now.toISOString());
    
    // Get tasks that match reminder criteria (for debugging)
    const matchingTasks = await prisma.task.findMany({
      where: {
        AND: [
          { reminderType: { not: 'none' } },
          { reminderType: { not: null } },
          { nextReminderDate: { lte: now } },
          { reminderAcknowledgedAt: null },
          { status: { not: 'completed' } },
          {
            OR: [
              { reminderStartDate: null },
              { reminderStartDate: { lte: now } },
            ],
          },
          {
            OR: [
              { reminderEndDate: null },
              { reminderEndDate: { gte: now } },
            ],
          },
          { assigneeId: { not: null } },
        ],
      },
      select: {
        id: true,
        title: true,
        reminderType: true,
        reminderFrequency: true,
        reminderStartDate: true,
        reminderEndDate: true,
        nextReminderDate: true,
        reminderAcknowledgedAt: true,
        status: true,
        assigneeId: true,
        reminderRule: true,
      },
    });

    console.log(`[Test Reminders] Found ${matchingTasks.length} tasks matching criteria`);
    console.log('[Test Reminders] Matching tasks:', matchingTasks.map(t => ({
      id: t.id,
      title: t.title,
      reminderType: t.reminderType,
      nextReminderDate: t.nextReminderDate,
      reminderAcknowledgedAt: t.reminderAcknowledgedAt,
      status: t.status,
    })));

    // Get io from app
    const io = req.app.get('io');
    
    // Process reminders
    const result = await processReminders(io);
    
    console.log(`[Test Reminders] Processing complete. Sent ${result.sent} reminders, ${result.errors} errors.`);

    res.json({
      success: true,
      message: 'Reminder processing completed',
      result: {
        processed: result.processed,
        sent: result.sent,
        errors: result.errors,
      },
      matchingTasks: matchingTasks.length,
      tasks: matchingTasks.map(t => ({
        id: t.id,
        title: t.title,
        reminderType: t.reminderType,
        nextReminderDate: t.nextReminderDate,
        reminderAcknowledgedAt: t.reminderAcknowledgedAt,
        status: t.status,
      })),
    });
  } catch (error) {
    console.error('[Test Reminders] Error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to process reminders',
      message: error instanceof Error ? error.message : 'Unknown error',
    });
  }
};

/**
 * Diagnostic endpoint to show all tasks with reminders configured
 */
export const getReminderDiagnostics = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const now = new Date();
    
    // Get ALL tasks with reminders (regardless of criteria)
    const allTasksWithReminders = await prisma.task.findMany({
      where: {
        AND: [
          { reminderType: { not: 'none' } },
          { reminderType: { not: null } },
        ],
      },
      select: {
        id: true,
        title: true,
        reminderType: true,
        reminderFrequency: true,
        reminderStartDate: true,
        reminderEndDate: true,
        nextReminderDate: true,
        reminderAcknowledgedAt: true,
        status: true,
        assigneeId: true,
        reminderRule: true,
        createdAt: true,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    // Analyze each task
    const analysis = allTasksWithReminders.map(task => {
      const reasons: string[] = [];
      
      if (!task.nextReminderDate) {
        reasons.push('nextReminderDate is null (not initialized)');
      } else if (new Date(task.nextReminderDate) > now) {
        reasons.push(`nextReminderDate is in the future: ${task.nextReminderDate}`);
      }
      
      if (task.reminderAcknowledgedAt) {
        reasons.push(`Already acknowledged at: ${task.reminderAcknowledgedAt}`);
      }
      
      if (task.status === 'completed') {
        reasons.push('Task is completed');
      }
      
      if (!task.assigneeId) {
        reasons.push('No assignee');
      }
      
      if (task.reminderStartDate && new Date(task.reminderStartDate) > now) {
        reasons.push(`reminderStartDate is in the future: ${task.reminderStartDate}`);
      }
      
      if (task.reminderEndDate && new Date(task.reminderEndDate) < now) {
        reasons.push(`reminderEndDate is in the past: ${task.reminderEndDate}`);
      }
      
      return {
        ...task,
        wouldMatch: reasons.length === 0,
        reasons: reasons.length > 0 ? reasons : ['Should trigger!'],
      };
    });

    res.json({
      success: true,
      currentTime: now.toISOString(),
      totalTasksWithReminders: allTasksWithReminders.length,
      analysis: analysis,
    });
  } catch (error) {
    console.error('[Reminder Diagnostics] Error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to get reminder diagnostics',
      message: error instanceof Error ? error.message : 'Unknown error',
    });
  }
};



