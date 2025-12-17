import prisma from '../database';
import { addDays, addWeeks, addMonths, isBefore, format, getDay } from 'date-fns';
import { createNotification, NotificationTypes } from './notificationService';

interface ReminderRule {
  interval?: number; // e.g., every 2 days, every 3 weeks
  weekdays?: string[]; // ['MO', 'TU', 'WE', ...] for weekly
  monthlyDay?: number; // Day of month (1-31) for monthly
}

/**
 * Parse reminder rule from JSON string
 */
export const parseReminderRule = (ruleString: string | null): ReminderRule | null => {
  if (!ruleString) return null;
  try {
    return JSON.parse(ruleString);
  } catch {
    return null;
  }
};

/**
 * Calculate the next reminder date based on reminder type, frequency, and rule
 */
export const calculateNextReminderDate = (
  reminderType: string,
  reminderFrequency: number,
  fromDate: Date,
  reminderRule: ReminderRule | null = null
): Date => {
  const date = new Date(fromDate);
  
  switch (reminderType) {
    case 'daily':
      return addDays(date, reminderFrequency);
    
    case 'weekly':
      // For weekly, find the next occurrence based on weekdays if specified
      if (reminderRule?.weekdays && reminderRule.weekdays.length > 0) {
        const weekdayMap: { [key: string]: number } = {
          'MO': 1, 'TU': 2, 'WE': 3, 'TH': 4, 'FR': 5, 'SA': 6, 'SU': 0
        };
        
        let candidateDate = addDays(date, 1);
        let attempts = 0;
        const maxAttempts = 14; // Don't search more than 2 weeks ahead
        
        while (attempts < maxAttempts) {
          const dayOfWeek = candidateDate.getDay();
          const dayName = Object.keys(weekdayMap).find(key => weekdayMap[key] === dayOfWeek);
          
          if (dayName && reminderRule.weekdays.includes(dayName)) {
            return candidateDate;
          }
          
          candidateDate = addDays(candidateDate, 1);
          attempts++;
        }
        
        // Fallback: if no weekday match found, use interval-based weekly
        return addWeeks(date, reminderFrequency);
      } else {
        return addWeeks(date, reminderFrequency);
      }
    
    case 'biweekly':
      return addWeeks(date, reminderFrequency * 2);
    
    case 'monthly':
      // For monthly, add interval months, then adjust to the specified day
      const nextMonth = addMonths(date, reminderFrequency);
      if (reminderRule?.monthlyDay) {
        // Set to the specified day of the month
        const year = nextMonth.getFullYear();
        const month = nextMonth.getMonth();
        const daysInMonth = new Date(year, month + 1, 0).getDate();
        const day = Math.min(reminderRule.monthlyDay, daysInMonth);
        return new Date(year, month, day);
      } else {
        return nextMonth;
      }
    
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

        // Parse reminder rule if available
        const reminderRule = parseReminderRule(task.reminderRule || null);
        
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
  reminderRule: string | null = null
): Promise<Date | null> => {
  if (!reminderType || reminderType === 'none') {
    return null;
  }

  // Use reminderStartDate if provided, otherwise use task startDate or current date
  const startDate = reminderStartDate || new Date();
  
  // Parse reminder rule if available
  const parsedRule = parseReminderRule(reminderRule);
  
  // Calculate first reminder date
  const firstReminderDate = calculateNextReminderDate(
    reminderType,
    reminderFrequency,
    startDate,
    parsedRule
  );

  // Check if first reminder date exceeds end date
  if (reminderEndDate && isBefore(reminderEndDate, firstReminderDate)) {
    return null; // No reminders needed
  }

  return firstReminderDate;
};


