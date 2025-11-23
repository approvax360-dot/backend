import prisma from '../database';
import { Task } from '@prisma/client';
import { addDays, addWeeks, addMonths, isBefore, parseISO, format } from 'date-fns';

interface RecurrenceRule {
  interval?: number; // e.g., every 2 days, every 3 weeks
  weekdays?: string[]; // ['MO', 'TU', 'WE', ...] for weekly
  monthlyDay?: number; // Day of month (1-31) for monthly
  ends?: 'never' | 'on_date' | 'after';
  endDate?: string; // ISO date string
  occurrences?: number; // Number of occurrences
  durationDays?: number; // Task completion duration in days (for recurring tasks)
}

/**
 * Parse recurrence rule from JSON string
 */
export const parseRecurrenceRule = (ruleString: string | null): RecurrenceRule | null => {
  if (!ruleString) return null;
  try {
    return JSON.parse(ruleString);
  } catch {
    return null;
  }
};

/**
 * Calculate next recurrence date based on type and rule
 */
export const calculateNextRecurrenceDate = (
  currentDate: Date,
  recurrenceType: string,
  rule: RecurrenceRule | null
): Date | null => {
  if (!recurrenceType || recurrenceType === 'none' || !rule) {
    return null;
  }

  const interval = rule.interval || 1;

  switch (recurrenceType) {
    case 'daily':
      return addDays(currentDate, interval);

    case 'weekly':
      // For weekly, we need to find the next occurrence based on weekdays
      if (rule.weekdays && rule.weekdays.length > 0) {
        const weekdayMap: { [key: string]: number } = {
          'MO': 1, 'TU': 2, 'WE': 3, 'TH': 4, 'FR': 5, 'SA': 6, 'SU': 0
        };
        
        let nextDate = addDays(currentDate, 1);
        let attempts = 0;
        const maxAttempts = 14; // Don't search more than 2 weeks ahead
        
        while (attempts < maxAttempts) {
          const dayOfWeek = nextDate.getDay();
          const dayName = Object.keys(weekdayMap).find(key => weekdayMap[key] === dayOfWeek);
          
          if (dayName && rule.weekdays.includes(dayName)) {
            return nextDate;
          }
          
          nextDate = addDays(nextDate, 1);
          attempts++;
        }
        
        // Fallback: if no weekday match found, use interval-based weekly
        return addWeeks(currentDate, interval);
      }
      return addWeeks(currentDate, interval);

    case 'monthly':
      // For monthly, add interval months, then adjust to the specified day
      const nextMonth = addMonths(currentDate, interval);
      if (rule.monthlyDay) {
        // Set to the specified day of the month
        const year = nextMonth.getFullYear();
        const month = nextMonth.getMonth();
        const daysInMonth = new Date(year, month + 1, 0).getDate();
        const day = Math.min(rule.monthlyDay, daysInMonth);
        return new Date(year, month, day);
      }
      return nextMonth;

    default:
      return null;
  }
};

/**
 * Check if recurrence should continue based on end conditions
 */
export const shouldContinueRecurrence = (
  rule: RecurrenceRule | null,
  occurrenceCount: number
): boolean => {
  if (!rule) return false;

  if (rule.ends === 'never') {
    return true;
  }

  if (rule.ends === 'after' && rule.occurrences) {
    return occurrenceCount < rule.occurrences;
  }

  if (rule.ends === 'on_date' && rule.endDate) {
    const endDate = parseISO(rule.endDate);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return isBefore(today, endDate) || format(today, 'yyyy-MM-dd') === format(endDate, 'yyyy-MM-dd');
  }

  return false;
};

/**
 * Create a new task instance from a recurring task
 */
export const createRecurringTaskInstance = async (
  parentTask: Task & { creator: { id: string; name: string; email: string } | null }
): Promise<Task | null> => {
  try {
    const rule = parseRecurrenceRule(parentTask.recurrenceRule || null);
    
    if (!rule || !shouldContinueRecurrence(rule, 0)) {
      return null;
    }

    // Calculate dates for the new instance
    const now = new Date();
    const baseStartDate = parentTask.startDate ? new Date(parentTask.startDate) : now;
    const baseDueDate = parentTask.dueDate ? new Date(parentTask.dueDate) : null;

    // ✅ Use durationDays from recurrence rule if available, otherwise calculate from dates
    let durationDays = rule.durationDays;
    if (!durationDays && baseStartDate && baseDueDate) {
      // Fallback: Calculate duration from existing dates
      durationDays = Math.ceil((baseDueDate.getTime() - baseStartDate.getTime()) / (1000 * 60 * 60 * 24));
    }

    // Calculate new dates based on recurrence
    const nextRecurrenceDate = calculateNextRecurrenceDate(
      baseStartDate,
      parentTask.recurrenceType || 'none',
      rule
    );

    if (!nextRecurrenceDate) {
      return null;
    }

    const newStartDate = nextRecurrenceDate;
    // ✅ Use durationDays if available (from rule or calculated), otherwise null
    const newDueDate = durationDays && durationDays > 0 ? addDays(newStartDate, durationDays) : null;

    // Create the new task instance
    const newTask = await prisma.task.create({
      data: {
        title: parentTask.title,
        description: parentTask.description,
        creatorId: parentTask.creatorId,
        assigneeId: parentTask.assigneeId,
        assigneeType: parentTask.assigneeType,
        departmentId: parentTask.departmentId,
        amount: parentTask.amount,
        approvalType: parentTask.approvalType,
        approvalTemplateId: parentTask.approvalTemplateId,
        status: 'open',
        flagId: parentTask.flagId,
        startDate: newStartDate,
        dueDate: newDueDate,
        recurrenceType: parentTask.recurrenceType,
        recurrenceRule: parentTask.recurrenceRule,
        parentTaskId: parentTask.id,
        // Calculate next recurrence date for this new instance
        nextRecurrenceDate: calculateNextRecurrenceDate(
          newStartDate,
          parentTask.recurrenceType || 'none',
          rule
        ),
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
      },
    });

    // Copy approvers from parent task if they exist
    const parentApprovers = await prisma.taskApprover.findMany({
      where: { taskId: parentTask.id },
      orderBy: { levelOrder: 'asc' },
    });

    for (const approver of parentApprovers) {
      await prisma.taskApprover.create({
        data: {
          taskId: newTask.id,
          levelOrder: approver.levelOrder,
          approverUserId: approver.approverUserId,
          status: 'pending',
        },
      });
    }

    // Create activity log
    await prisma.taskActivity.create({
      data: {
        taskId: newTask.id,
        userId: parentTask.creatorId,
        action: 'created',
        fieldName: 'recurrence',
        oldValue: null,
        newValue: 'recurring_instance',
        description: `Recurring task instance created from parent task`,
      },
    });

    return newTask;
  } catch (error) {
    console.error('Error creating recurring task instance:', error);
    return null;
  }
};

/**
 * Process all recurring tasks that are due
 * This should be called by a cron job daily
 */
export const processRecurringTasks = async (): Promise<number> => {
  try {
    const now = new Date();
    now.setHours(0, 0, 0, 0);

    // Find all tasks with recurrence that are due today or in the past
    // Only process parent tasks (not child instances)
    const recurringTasks = await prisma.task.findMany({
      where: {
        recurrenceType: { not: null, notIn: ['none', ''] },
        nextRecurrenceDate: { lte: now },
        parentTaskId: null, // ✅ Only process parent tasks, not child instances
        status: { not: 'rejected' }, // Don't create instances for rejected tasks
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
      },
    });

    let createdCount = 0;

    for (const task of recurringTasks) {
      const rule = parseRecurrenceRule(task.recurrenceRule || null);
      
      if (!rule) continue;

      // Count existing child tasks to check occurrence limit
      const childTasksCount = await prisma.task.count({
        where: { parentTaskId: task.id },
      });

      if (!shouldContinueRecurrence(rule, childTasksCount)) {
        // Recurrence has ended, update parent task
        // Preserve updatedAt when clearing recurrence
        const currentTask = await prisma.task.findUnique({
          where: { id: task.id },
          select: { updatedAt: true },
        });
        
        await prisma.task.update({
          where: { id: task.id },
          data: {
            recurrenceType: null,
            recurrenceRule: null,
            nextRecurrenceDate: null,
            updatedAt: currentTask?.updatedAt, // ✅ Preserve original updatedAt
          },
        });
        continue;
      }

      // ✅ Check for duplicate instance before creating
      // Prevent creating multiple instances for the same nextRecurrenceDate
      const targetDate = task.nextRecurrenceDate || task.startDate;
      if (targetDate) {
        const dateStart = new Date(targetDate);
        dateStart.setHours(0, 0, 0, 0);
        const dateEnd = new Date(targetDate);
        dateEnd.setHours(23, 59, 59, 999);

        const existingInstance = await prisma.task.findFirst({
          where: {
            parentTaskId: task.id,
            startDate: {
              gte: dateStart,
              lte: dateEnd,
            },
          },
        });

        if (existingInstance) {
          console.log(`[Recurring Tasks] Instance already exists for task ${task.id} on ${targetDate.toISOString().split('T')[0]}. Skipping.`);
          
          // Still update nextRecurrenceDate to prevent reprocessing
          const nextDate = calculateNextRecurrenceDate(
            task.nextRecurrenceDate || new Date(),
            task.recurrenceType || 'none',
            rule
          );
          
          if (nextDate) {
            const currentTask = await prisma.task.findUnique({
              where: { id: task.id },
              select: { updatedAt: true },
            });
            
            await prisma.task.update({
              where: { id: task.id },
              data: {
                nextRecurrenceDate: nextDate,
                updatedAt: currentTask?.updatedAt, // ✅ Preserve original updatedAt
              },
            });
          }
          continue;
        }
      }

      // Create new instance
      const newTask = await createRecurringTaskInstance(task as any);

      if (newTask) {
        createdCount++;

        // Update parent task's next recurrence date
        const nextDate = calculateNextRecurrenceDate(
          task.nextRecurrenceDate || new Date(),
          task.recurrenceType || 'none',
          rule
        );

        if (nextDate) {
          // ✅ Preserve original updatedAt when updating system field
          const currentTask = await prisma.task.findUnique({
            where: { id: task.id },
            select: { updatedAt: true },
          });

          await prisma.task.update({
            where: { id: task.id },
            data: {
              nextRecurrenceDate: nextDate,
              updatedAt: currentTask?.updatedAt, // ✅ Preserve original updatedAt
            },
          });
        }
      }
    }

    console.log(`[Recurring Tasks] Processed ${recurringTasks.length} tasks, created ${createdCount} instances`);
    return createdCount;
  } catch (error) {
    console.error('Error processing recurring tasks:', error);
    return 0;
  }
};

