import prisma from '../database';
import { addDays, addWeeks, addMonths, isBefore, format } from 'date-fns';
import { createNotification, NotificationTypes } from './notificationService';

/**
 * Reminder rule interface
 */
export interface ReminderRule {
  weekdays?: string[]; // ['MO', 'TU', 'WE', ...] for weekly
  monthlyDay?: number; // Day of month (1-31) for monthly
}

/**
 * Calculate the next reminder date based on reminder type and frequency
 */
export const calculateNextReminderDate = (
  reminderType: string,
  reminderFrequency: number,
  fromDate: Date,
  reminderRule?: ReminderRule | null
): Date => {
  const date = new Date(fromDate);
  
  switch (reminderType) {
    case 'daily':
      return addDays(date, reminderFrequency);
    case 'weekly':
      // If weekdays specified, find next matching weekday
      if (reminderRule?.weekdays && reminderRule.weekdays.length > 0) {
        // Find next weekday from weekdays array
        const dayNames = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
        let currentDate = new Date(date);
        let attempts = 0;
        
        while (attempts < 14) { // Check up to 2 weeks ahead
          const dayName = dayNames[currentDate.getDay()];
          if (reminderRule.weekdays.includes(dayName)) {
            return currentDate;
          }
          currentDate = addDays(currentDate, 1);
          attempts++;
        }
        // Fallback: add weeks if no match found
        return addWeeks(date, reminderFrequency);
      }
      return addWeeks(date, reminderFrequency);
    case 'biweekly':
      return addWeeks(date, reminderFrequency * 2);
    case 'monthly':
      // If monthlyDay specified, calculate next occurrence
      if (reminderRule?.monthlyDay) {
        const targetDay = Math.min(reminderRule.monthlyDay, 31);
        let nextDate = new Date(date);
        nextDate.setDate(targetDay);
        
        // If target day has passed this month, move to next month
        if (nextDate <= date) {
          nextDate = addMonths(nextDate, reminderFrequency);
        }
        
        // Handle months with fewer days (e.g., Feb 31 -> Feb 28/29)
        const daysInMonth = new Date(nextDate.getFullYear(), nextDate.getMonth() + 1, 0).getDate();
        if (targetDay > daysInMonth) {
          nextDate.setDate(daysInMonth);
        } else {
          nextDate.setDate(targetDay);
        }
        
        return nextDate;
      }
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
    // Note: We check nextReminderDate <= now regardless of acknowledgment status
    // because processReminders will reset reminderAcknowledgedAt when sending the reminder
    // This allows the next reminder to be sent even if the previous one was acknowledged
    const tasksNeedingReminders = await prisma.task.findMany({
      where: {
        AND: [
          { reminderType: { not: 'none' } },
          { reminderType: { not: null } },
          { nextReminderDate: { lte: now } },
          // Removed: { reminderAcknowledgedAt: null } - We allow reminders to be sent
          // even if previous reminder was acknowledged, because we reset it when sending
          { status: { not: 'completed' } },
          // Allow null reminderStartDate (treat as started), or ensure it's <= now
          {
            OR: [
              { reminderStartDate: null },
              { reminderStartDate: { lte: now } },
            ],
          },
          // End date window (null = never ends)
          {
            OR: [
              { reminderEndDate: null },
              { reminderEndDate: { gte: now } },
            ],
          },
          { assigneeId: { not: null } }, // Must have an assignee
        ],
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

        // Parse reminderRule if it exists
        let reminderRule: ReminderRule | null = null;
        if (task.reminderRule) {
          try {
            reminderRule = typeof task.reminderRule === 'string' 
              ? JSON.parse(task.reminderRule) 
              : task.reminderRule;
          } catch (e) {
            console.error(`Failed to parse reminderRule for task ${task.id}:`, e);
          }
        }

        // Calculate next reminder date
        const nextReminderDate = calculateNextReminderDate(
          task.reminderType!,
          task.reminderFrequency || 1,
          now,
          reminderRule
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
  reminderEndDate: Date | null,
  reminderRule?: ReminderRule | null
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
    startDate,
    reminderRule
  );

  // Check if first reminder date exceeds end date
  if (reminderEndDate && isBefore(reminderEndDate, firstReminderDate)) {
    return null; // No reminders needed
  }

  return firstReminderDate;
};


