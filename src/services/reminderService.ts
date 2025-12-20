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
    // Step 1: Get all tasks with past due reminders (basic filter)
    const tasksWithPastReminders = await prisma.task.findMany({
      where: {
        AND: [
          { reminderType: { not: 'none' } },
          { reminderType: { not: null } }
        ],
        nextReminderDate: { lte: now },
        assigneeId: { not: null }
      },
      select: {
        id: true,
        title: true,
        reminderType: true,
        nextReminderDate: true,
        reminderStartDate: true,
        reminderEndDate: true,
        reminderAcknowledgedAt: true,
        status: true,
        assigneeId: true
      }
    });

    // Step 2: Filter in JavaScript to avoid Prisma query complexity
    const tasksNeedingReminders = tasksWithPastReminders.filter(task => {
      // Removed acknowledgment check - reminders should recur until task completion
      // Acknowledgment only marks that specific reminder as seen, doesn't stop future reminders
      
      // Not completed
      if (task.status === 'completed') return false;
      
      // reminderStartDate check: null or <= now (date-only comparison)
      // If missing, use current date as default (reminders start immediately)
      // Convert to Date object for comparison
      const startDate = task.reminderStartDate ? new Date(task.reminderStartDate) : now;
      if (startDate) {
        // Compare dates only (ignore time) - if startDate is today or in past, allow
        const startDateOnly = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
        const nowDateOnly = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        if (startDateOnly > nowDateOnly) return false;
      }
      
      // reminderEndDate check: null or >= now (date-only comparison, inclusive)
      // Convert to Date object for comparison
      const endDate = task.reminderEndDate ? new Date(task.reminderEndDate) : null;
      if (endDate) {
        // Compare dates only (ignore time) - if endDate is today or in future, allow
        // End date should be inclusive (reminders can be sent on the end date)
        const endDateOnly = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());
        const nowDateOnly = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        if (endDateOnly < nowDateOnly) return false;
      }
      
      return true;
    });

    // Step 3: Fetch full task data with relations for the filtered tasks
    const taskIds = tasksNeedingReminders.map(t => t.id);
    const tasksNeedingRemindersFull = taskIds.length > 0 ? await prisma.task.findMany({
      where: {
        id: { in: taskIds }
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
    }) : [];

    processed = tasksNeedingRemindersFull.length;

    for (const task of tasksNeedingRemindersFull) {
      try {
        // Re-validate task status and assignee before processing
        const currentTask = await prisma.task.findUnique({
          where: { id: task.id },
          select: {
            id: true,
            status: true,
            assigneeId: true,
            reminderType: true,
            reminderFrequency: true,
            reminderRule: true,
            reminderEndDate: true,
            reminderCount: true,
            dueDate: true,
            title: true
          }
        });

        // Skip if task no longer exists, is completed, or has no assignee
        if (!currentTask || currentTask.status === 'completed' || !currentTask.assigneeId) {
          console.log(`[Reminder] Skipping task ${task.id}: ${!currentTask ? 'not found' : currentTask.status === 'completed' ? 'completed' : 'no assignee'}`);
          continue;
        }

        // Verify assignee still exists and is active
        const assignee = await prisma.user.findUnique({
          where: { id: currentTask.assigneeId },
          select: { id: true, active: true }
        });

        if (!assignee || !assignee.active) {
          console.log(`[Reminder] Skipping task ${task.id}: assignee ${currentTask.assigneeId} not found or inactive`);
          continue;
        }

        // Parse reminder rule if available
        const reminderRule = parseReminderRule(currentTask.reminderRule || null);

        // Calculate next reminder date
        const nextReminderDate = calculateNextReminderDate(
          currentTask.reminderType!,
          currentTask.reminderFrequency || 1,
          now,
          reminderRule
        );

        // Check if next reminder date exceeds end date
        let finalNextReminderDate = nextReminderDate;
        if (currentTask.reminderEndDate && isBefore(currentTask.reminderEndDate, nextReminderDate)) {
          // Next reminder would be after end date, so set to null (no more reminders)
          finalNextReminderDate = null as any;
        }

        // Use transaction to ensure atomicity
        await prisma.$transaction(async (tx) => {
          // Send notification to assignee
          // assigneeId is guaranteed to be non-null due to earlier check
          try {
            await createNotification({
              userId: currentTask.assigneeId!,
              type: NotificationTypes.REMINDER_DUE,
              title: 'Task Reminder',
              message: `Reminder: "${currentTask.title}"${currentTask.dueDate ? ` is due on ${format(new Date(currentTask.dueDate), 'MMM d, yyyy')}` : ''}`,
              link: `/tasks/${currentTask.id}`,
              metadata: {
                taskId: currentTask.id,
                taskTitle: currentTask.title,
                reminderType: currentTask.reminderType,
                dueDate: currentTask.dueDate
              }
            }, io);
          } catch (notifError) {
            console.error(`[Reminder] Failed to send notification for task ${currentTask.id}:`, notifError);
            // Don't throw - we'll still update the reminder count but log the error
            // This allows the reminder cycle to continue even if notification fails
          }

          // Update task (always update even if notification failed, to prevent duplicate reminders)
          await tx.task.update({
            where: { id: currentTask.id },
            data: {
              lastReminderSentAt: now,
              reminderCount: { increment: 1 },
              nextReminderDate: finalNextReminderDate,
              // Reset acknowledgment flag for next reminder cycle
              reminderAcknowledgedAt: null
            }
          });

          // Create activity log (non-blocking - don't fail if this fails)
          // assigneeId is guaranteed to be non-null due to earlier check
          try {
            await tx.taskActivity.create({
              data: {
                taskId: currentTask.id,
                userId: currentTask.assigneeId!,
                action: 'reminder_sent',
                description: `Reminder sent for task "${currentTask.title}"`,
                fieldName: 'reminder',
                oldValue: null,
                newValue: `Reminder #${(currentTask.reminderCount || 0) + 1}`
              }
            });
          } catch (activityError) {
            console.error(`[Reminder] Failed to create activity log for task ${currentTask.id}:`, activityError);
            // Continue - activity log failure shouldn't block reminder processing
          }
        });

        sent++;
      } catch (error) {
        console.error(`[Reminder] Error processing reminder for task ${task.id}:`, error);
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

  // Use reminderStartDate if provided, otherwise use current date as default
  // This ensures reminders always have a start date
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


