import prisma from '../database';
import { addDays, addWeeks, addMonths, isBefore, format } from 'date-fns';
import { createNotification, NotificationTypes } from './notificationService';

/**
 * Calculate the next reminder date based on reminder type and frequency
 */
export const calculateNextReminderDate = (
  reminderType: string,
  reminderFrequency: number,
  fromDate: Date
): Date => {
  const date = new Date(fromDate);
  
  switch (reminderType) {
    case 'daily':
      return addDays(date, reminderFrequency);
    case 'weekly':
      return addWeeks(date, reminderFrequency);
    case 'biweekly':
      return addWeeks(date, reminderFrequency * 2);
    case 'monthly':
      return addMonths(date, reminderFrequency);
    default:
      return date;
  }
};

/**
 * Process reminders - find tasks with due reminders and send notifications
 * This should be called by a scheduled job (cron or similar)
 */
export const processReminders = async (io?: any): Promise<{
  processed: number;
  sent: number;
  errors: number;
}> => {
  const now = new Date();
  let processed = 0;
  let sent = 0;
  let errors = 0;

  try {
    // Find tasks with due reminders
    const tasksNeedingReminders = await prisma.task.findMany({
      where: {
        AND: [
          { reminderType: { not: 'none' } },
          { reminderType: { not: null } }
        ],
        nextReminderDate: { lte: now },
        reminderAcknowledgedAt: null, // Not yet acknowledged
        status: { not: 'completed' },
        reminderStartDate: { lte: now },
        OR: [
          { reminderEndDate: null },
          { reminderEndDate: { gte: now } }
        ],
        assigneeId: { not: null } // Must have an assignee
      },
      include: {
        assignee: {
          select: {
            id: true,
            name: true,
            email: true
          }
        },
        creator: {
          select: {
            id: true,
            name: true
          }
        }
      }
    });

    processed = tasksNeedingReminders.length;

    for (const task of tasksNeedingReminders) {
      try {
        if (!task.assigneeId) {
          continue; // Skip tasks without assignee
        }

        // Send notification to assignee
        await createNotification({
          userId: task.assigneeId,
          type: NotificationTypes.REMINDER_DUE,
          title: 'Task Reminder',
          message: `Reminder: "${task.title}"${task.dueDate ? ` is due on ${format(new Date(task.dueDate), 'MMM d, yyyy')}` : ''}`,
          link: `/tasks/${task.id}`,
          metadata: {
            taskId: task.id,
            taskTitle: task.title,
            reminderType: task.reminderType,
            dueDate: task.dueDate
          }
        }, io);

        // Calculate next reminder date
        const nextReminderDate = calculateNextReminderDate(
          task.reminderType!,
          task.reminderFrequency || 1,
          now
        );

        // Check if next reminder date exceeds end date
        let finalNextReminderDate = nextReminderDate;
        if (task.reminderEndDate && isBefore(task.reminderEndDate, nextReminderDate)) {
          // Next reminder would be after end date, so set to null (no more reminders)
          finalNextReminderDate = null as any;
        }

        // Update task
        await prisma.task.update({
          where: { id: task.id },
          data: {
            lastReminderSentAt: now,
            reminderCount: { increment: 1 },
            nextReminderDate: finalNextReminderDate,
            // Reset acknowledgment flag for next reminder cycle
            reminderAcknowledgedAt: null
          }
        });

        // Create activity log
        await prisma.taskActivity.create({
          data: {
            taskId: task.id,
            userId: task.assigneeId,
            action: 'reminder_sent',
            description: `Reminder sent for task "${task.title}"`,
            fieldName: 'reminder',
            oldValue: null,
            newValue: `Reminder #${(task.reminderCount || 0) + 1}`
          }
        });

        sent++;
      } catch (error) {
        console.error(`Error processing reminder for task ${task.id}:`, error);
        errors++;
      }
    }

    return { processed, sent, errors };
  } catch (error) {
    console.error('Error in processReminders:', error);
    throw error;
  }
};

/**
 * Initialize reminder for a task (calculate first nextReminderDate)
 */
export const initializeReminder = async (
  taskId: string,
  reminderType: string,
  reminderFrequency: number,
  reminderStartDate: Date | null,
  reminderEndDate: Date | null
): Promise<Date | null> => {
  if (!reminderType || reminderType === 'none') {
    return null;
  }

  // Use reminderStartDate if provided, otherwise use task startDate or current date
  const startDate = reminderStartDate || new Date();
  
  // Calculate first reminder date
  const firstReminderDate = calculateNextReminderDate(
    reminderType,
    reminderFrequency,
    startDate
  );

  // Check if first reminder date exceeds end date
  if (reminderEndDate && isBefore(reminderEndDate, firstReminderDate)) {
    return null; // No reminders needed
  }

  return firstReminderDate;
};


