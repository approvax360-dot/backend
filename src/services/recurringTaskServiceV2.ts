/**
 * Recurring Task Service V2 - Clean Implementation from Scratch
 * 
 * This is a fresh, simplified implementation of recurring tasks.
 * Key principles:
 * 1. Parent task = template (has recurrenceType, recurrenceRule, nextRecurrenceDate)
 * 2. Child tasks = instances (have parentTaskId, inherit most fields from parent)
 * 3. Simple state: active (recurrenceType not null) or stopped (recurrenceType null)
 * 4. No soft-delete complexity - just clear recurrenceType to stop
 */

import prisma from '../database';
import { Task } from '@prisma/client';
import { addDays, addWeeks, addMonths, isBefore, parseISO, format, getDay, getDate, startOfMonth, subDays } from 'date-fns';

// ============================================================================
// TYPES & INTERFACES
// ============================================================================

export interface RecurrenceRule {
  interval?: number; // e.g., every 2 days, every 3 weeks
  weekdays?: string[]; // ['MO', 'TU', 'WE', ...] for weekly
  monthlyDay?: number; // Day of month (1-31) for monthly
  ends?: 'never' | 'on_date' | 'after';
  endDate?: string; // ISO date string
  occurrences?: number; // Number of occurrences
  durationDays?: number; // Task completion duration in days
}

export interface RecurringTaskParent extends Task {
  recurrenceType: 'daily' | 'weekly' | 'monthly' | 'yearly';
  recurrenceRule: string;
  nextRecurrenceDate: Date;
  parentTaskId: null; // Parent tasks have no parent
}

export interface RecurringTaskChild extends Task {
  parentTaskId: string; // Child tasks reference their parent
}

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

/**
 * Parse recurrence rule from JSON string
 */
export function parseRecurrenceRule(ruleString: string | null): RecurrenceRule | null {
  if (!ruleString) return null;
  try {
    return JSON.parse(ruleString);
  } catch {
    return null;
  }
}

/**
 * Get organization ID from task
 */
export function getTaskOrganizationId(task: {
  creator?: { organizationId: string | null } | null;
  department?: { organizationId: string | null } | null;
  project?: { organizationId: string | null } | null;
}): string | null {
  return (
    task.creator?.organizationId ||
    task.department?.organizationId ||
    task.project?.organizationId ||
    null
  );
}

/**
 * Check if a date is a working day
 */
async function isValidWorkingDay(
  date: Date,
  organizationId: string | null
): Promise<boolean> {
  const dateStr = format(date, 'yyyy-MM-dd');
  const dayOfWeek = getDay(date); // 0 = Sunday, 6 = Saturday

  // Sunday is always a holiday
  if (dayOfWeek === 0) return false;

  if (!organizationId) {
    // If no organization, only check Sunday
    return true;
  }

  // Check if it's a holiday
  const holidays = await prisma.bankHoliday.findMany({
    where: {
      OR: [
        { organizationId: organizationId },
        { organizationId: null }, // Global holidays
      ],
    },
  });

  // Check exact date match and recurring holidays
  for (const holiday of holidays) {
    const holidayDate = new Date(holiday.date);
    const holidayDateStr = format(holidayDate, 'yyyy-MM-dd');
    
    if (holidayDateStr === dateStr) return false;
    
    if (holiday.isRecurring) {
      const holidayMonth = holidayDate.getMonth();
      const holidayDay = holidayDate.getDate();
      if (date.getMonth() === holidayMonth && date.getDate() === holidayDay) {
        return false;
      }
    }
  }

  // Check Saturday configuration
  if (dayOfWeek === 6) {
    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { settings: true },
    });

    let saturdayConfig = 'none';
    if (org?.settings) {
      try {
        const settings = JSON.parse(org.settings);
        saturdayConfig = settings.saturdayWorking || 'none';
      } catch {
        // Invalid JSON, use default
      }
    }

    if (saturdayConfig === 'none') return true;
    if (saturdayConfig === 'all') return false;

    if (saturdayConfig === 'alternate') {
      const monthStart = startOfMonth(date);
      const daysFromStart = Math.floor((date.getTime() - monthStart.getTime()) / (1000 * 60 * 60 * 24));
      const weekNumber = Math.floor(daysFromStart / 7);
      return weekNumber % 2 !== 0;
    }

    if (saturdayConfig === '2nd_4th') {
      const dayOfMonth = getDate(date);
      const monthStart = startOfMonth(date);
      const firstSaturday = 7 - getDay(monthStart);
      const saturdayNumber = Math.floor((dayOfMonth - firstSaturday) / 7) + 1;
      return !(saturdayNumber === 2 || saturdayNumber === 4);
    }
  }

  return true;
}

/**
 * Adjust date to working day
 */
async function adjustToWorkingDay(
  date: Date,
  recurrenceType: string,
  organizationId: string | null
): Promise<Date> {
  const isValid = await isValidWorkingDay(date, organizationId);
  
  if (isValid) return date;

  if (recurrenceType === 'daily') {
    // For daily: skip to next working day
    let nextDate = addDays(date, 1);
    let attempts = 0;
    const maxAttempts = 14;
    
    while (attempts < maxAttempts) {
      if (await isValidWorkingDay(nextDate, organizationId)) {
        return nextDate;
      }
      nextDate = addDays(nextDate, 1);
      attempts++;
    }
    return date;
  } else {
    // For weekly/monthly: move to one day prior
    let adjustedDate = subDays(date, 1);
    let attempts = 0;
    const maxAttempts = 7;
    
    while (attempts < maxAttempts) {
      if (await isValidWorkingDay(adjustedDate, organizationId)) {
        return adjustedDate;
      }
      adjustedDate = subDays(adjustedDate, 1);
      attempts++;
    }
    return date;
  }
}

// ============================================================================
// CORE RECURRENCE LOGIC
// ============================================================================

/**
 * Calculate next recurrence date
 */
export async function calculateNextRecurrenceDate(
  currentDate: Date,
  recurrenceType: string,
  rule: RecurrenceRule | null,
  organizationId: string | null = null
): Promise<Date | null> {
  if (!recurrenceType || recurrenceType === 'none' || !rule) {
    return null;
  }

  const interval = rule.interval || 1;
  let nextDate: Date | null = null;

  switch (recurrenceType) {
    case 'daily':
      nextDate = addDays(currentDate, interval);
      break;

    case 'weekly':
      if (rule.weekdays && rule.weekdays.length > 0) {
        const weekdayMap: { [key: string]: number } = {
          'MO': 1, 'TU': 2, 'WE': 3, 'TH': 4, 'FR': 5, 'SA': 6, 'SU': 0
        };
        
        let candidateDate = addDays(currentDate, 1);
        let attempts = 0;
        const maxAttempts = 14;
        
        while (attempts < maxAttempts) {
          const dayOfWeek = candidateDate.getDay();
          const dayName = Object.keys(weekdayMap).find(key => weekdayMap[key] === dayOfWeek);
          
          if (dayName && rule.weekdays.includes(dayName)) {
            nextDate = candidateDate;
            break;
          }
          
          candidateDate = addDays(candidateDate, 1);
          attempts++;
        }
        
        if (!nextDate) {
          nextDate = addWeeks(currentDate, interval);
        }
      } else {
        nextDate = addWeeks(currentDate, interval);
      }
      break;

    case 'monthly':
      const nextMonth = addMonths(currentDate, interval);
      if (rule.monthlyDay) {
        const year = nextMonth.getFullYear();
        const month = nextMonth.getMonth();
        const daysInMonth = new Date(year, month + 1, 0).getDate();
        const day = Math.min(rule.monthlyDay, daysInMonth);
        nextDate = new Date(year, month, day);
      } else {
        nextDate = nextMonth;
      }
      break;

    case 'yearly':
      // For yearly, add 12 months
      nextDate = addMonths(currentDate, 12 * interval);
      break;

    default:
      return null;
  }

  if (!nextDate) return null;

  // Adjust to working day
  if (organizationId) {
    return await adjustToWorkingDay(nextDate, recurrenceType, organizationId);
  }

  return nextDate;
}

/**
 * Check if recurrence should continue
 */
export function shouldContinueRecurrence(
  rule: RecurrenceRule | null,
  occurrenceCount: number
): boolean {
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
}

// ============================================================================
// TASK INSTANCE CREATION
// ============================================================================

/**
 * Create a new task instance from a recurring parent task
 */
export async function createRecurringTaskInstance(
  parentTask: RecurringTaskParent & {
    creator?: { id: string; name: string; email: string; organizationId: string | null } | null;
    department?: { organizationId: string | null } | null;
    project?: { organizationId: string | null } | null;
  }
): Promise<Task | null> {
  try {
    const rule = parseRecurrenceRule(parentTask.recurrenceRule);
    if (!rule) {
      console.error('[Recurring V2] Invalid recurrence rule for task:', parentTask.id);
      return null;
    }

    const organizationId = getTaskOrganizationId(parentTask);
    
    // Calculate dates
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    
    const durationDays = rule.durationDays || 1;
    const startDate = new Date(today);
    const dueDate = addDays(startDate, durationDays - 1);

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
        priorityFlag: (parentTask as any).priorityFlag || null,
        priorityNotes: (parentTask as any).priorityNotes || null,
        startDate,
        dueDate,
        projectId: parentTask.projectId,
        folderId: parentTask.folderId,
        flagId: parentTask.flagId,
        // Mark as child task
        parentTaskId: parentTask.id,
        // No recurrence fields - only parent has those
        recurrenceType: null,
        recurrenceRule: null,
        nextRecurrenceDate: null,
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: true,
      },
    });

    // Update parent's nextRecurrenceDate
    const nextDate = await calculateNextRecurrenceDate(
      today,
      parentTask.recurrenceType,
      rule,
      organizationId
    );

    await prisma.task.update({
      where: { id: parentTask.id },
      data: {
        nextRecurrenceDate: nextDate,
      },
    });

    console.log(`[Recurring V2] Created task instance ${newTask.id} from parent ${parentTask.id}`);
    return newTask;
  } catch (error: any) {
    console.error('[Recurring V2] Failed to create task instance:', error);
    return null;
  }
}

// ============================================================================
// PROCESS RECURRING TASKS (MAIN FUNCTION)
// ============================================================================

/**
 * Process all active recurring tasks and create new instances
 * This is the main function that should be called by a cron job
 */
export async function processRecurringTasks(): Promise<{
  processed: number;
  created: number;
  errors: number;
}> {
  console.log('[Recurring V2] Starting recurring task processing...');
  
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  try {
    // Find all active parent recurring tasks that are due
    const dueRecurringTasks = await prisma.task.findMany({
      where: {
        parentTaskId: null, // Only parent tasks
        recurrenceType: { in: ['daily', 'weekly', 'monthly', 'yearly'] },
        nextRecurrenceDate: {
          lte: today, // Due today or earlier
        },
      },
      select: {
        id: true,
        title: true,
        description: true,
        creatorId: true,
        assigneeId: true,
        assigneeType: true,
        departmentId: true,
        amount: true,
        approvalType: true,
        approvalTemplateId: true,
        priorityFlag: true,
        priorityNotes: true,
        startDate: true,
        dueDate: true,
        projectId: true,
        folderId: true,
        flagId: true,
        recurrenceType: true,
        recurrenceRule: true,
        nextRecurrenceDate: true,
        parentTaskId: true,
        creator: { select: { id: true, name: true, email: true, organizationId: true } },
        department: { select: { organizationId: true } },
        project: { select: { organizationId: true } },
        _count: {
          select: { childTasks: true },
        },
      },
    });

    console.log(`[Recurring V2] Found ${dueRecurringTasks.length} recurring tasks due for processing`);

    let created = 0;
    let errors = 0;

    for (const parentTask of dueRecurringTasks) {
      try {
        const rule = parseRecurrenceRule(parentTask.recurrenceRule);
        if (!rule) {
          console.error(`[Recurring V2] Invalid rule for task ${parentTask.id}`);
          errors++;
          continue;
        }

        // Check if recurrence should continue
        const occurrenceCount = parentTask._count.childTasks;
        if (!shouldContinueRecurrence(rule, occurrenceCount)) {
          console.log(`[Recurring V2] Recurrence ended for task ${parentTask.id} (count: ${occurrenceCount})`);
          // Stop recurrence by clearing recurrenceType
          await prisma.task.update({
            where: { id: parentTask.id },
            data: {
              recurrenceType: null,
              recurrenceRule: null,
              nextRecurrenceDate: null,
            },
          });
          continue;
        }

        // Create new instance
        const instance = await createRecurringTaskInstance(parentTask as any);
        if (instance) {
          created++;
        } else {
          errors++;
        }
      } catch (error: any) {
        console.error(`[Recurring V2] Error processing task ${parentTask.id}:`, error);
        errors++;
      }
    }

    console.log(`[Recurring V2] Processing complete. Created: ${created}, Errors: ${errors}`);

    return {
      processed: dueRecurringTasks.length,
      created,
      errors,
    };
  } catch (error: any) {
    console.error('[Recurring V2] Fatal error in processRecurringTasks:', error);
    throw error;
  }
}

// ============================================================================
// STOP RECURRENCE
// ============================================================================

/**
 * Stop a recurring task (simple - just clear recurrence fields)
 */
export async function stopRecurringTask(taskId: string, userId: string): Promise<boolean> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
    });

    if (!task || !task.recurrenceType || task.parentTaskId) {
      return false; // Not a valid parent recurring task
    }

    // Simply clear recurrence fields
    await prisma.task.update({
      where: { id: taskId },
      data: {
        recurrenceType: null,
        recurrenceRule: null,
        nextRecurrenceDate: null,
      },
    });

    // Create activity log
    await prisma.taskActivity.create({
      data: {
        taskId,
        userId,
        action: 'recurrence_stopped',
        fieldName: 'recurrence',
        oldValue: task.recurrenceType,
        newValue: 'stopped',
        description: 'Recurring task stopped',
      },
    });

    console.log(`[Recurring V2] Stopped recurring task ${taskId}`);
    return true;
  } catch (error: any) {
    console.error(`[Recurring V2] Failed to stop recurring task ${taskId}:`, error);
    return false;
  }
}

