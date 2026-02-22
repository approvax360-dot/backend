import prisma from '../database';
import { Task } from '@prisma/client';
import { addDays, addWeeks, addMonths, isBefore, parseISO, format, getDay, getDate, startOfMonth, subDays, differenceInDays } from 'date-fns';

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
 * Check if a date is a working day (not a holiday or non-working Saturday)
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
    
    // Check exact match
    if (holidayDateStr === dateStr) return false;
    
    // Check recurring holidays (same month and day)
    if (holiday.isRecurring) {
      const holidayMonth = holidayDate.getMonth();
      const holidayDay = holidayDate.getDate();
      if (date.getMonth() === holidayMonth && date.getDate() === holidayDay) {
        return false;
      }
    }
  }

  // Check Saturday configuration
  if (dayOfWeek === 6) { // Saturday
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

    // Reversed logic: config specifies NON-WORKING Saturdays
    if (saturdayConfig === 'none') return true; // All Saturdays are working
    if (saturdayConfig === 'all') return false; // All Saturdays are non-working

    if (saturdayConfig === 'alternate') {
      const monthStart = startOfMonth(date);
      const daysFromStart = Math.floor((date.getTime() - monthStart.getTime()) / (1000 * 60 * 60 * 24));
      const weekNumber = Math.floor(daysFromStart / 7);
      return weekNumber % 2 !== 0; // Odd weeks = working, even weeks = non-working
    }

    if (saturdayConfig === '2nd_4th') {
      const dayOfMonth = getDate(date);
      const monthStart = startOfMonth(date);
      const firstSaturday = 7 - getDay(monthStart);
      const saturdayNumber = Math.floor((dayOfMonth - firstSaturday) / 7) + 1;
      return !(saturdayNumber === 2 || saturdayNumber === 4);
    }
  }

  // Monday to Friday are always working days (if not holidays)
  return true;
}

/**
 * Adjust date to working day based on recurrence type
 * - For daily: skip non-working days (find next working day)
 * - For others: move to one day prior if non-working
 */
async function adjustToWorkingDay(
  date: Date,
  recurrenceType: string,
  organizationId: string | null
): Promise<Date> {
  const isValid = await isValidWorkingDay(date, organizationId);
  
  if (isValid) {
    return date;
  }

  if (recurrenceType === 'daily') {
    // For daily: skip to next working day
    let nextDate = addDays(date, 1);
    let attempts = 0;
    const maxAttempts = 14; // Don't search more than 2 weeks ahead
    
    while (attempts < maxAttempts) {
      if (await isValidWorkingDay(nextDate, organizationId)) {
        return nextDate;
      }
      nextDate = addDays(nextDate, 1);
      attempts++;
    }
    
    // Fallback: return original date if no working day found
    return date;
  } else {
    // For weekly/monthly: move to one day prior
    let adjustedDate = subDays(date, 1);
    let attempts = 0;
    const maxAttempts = 7; // Don't search more than a week back
    
    while (attempts < maxAttempts) {
      if (await isValidWorkingDay(adjustedDate, organizationId)) {
        return adjustedDate;
      }
      adjustedDate = subDays(adjustedDate, 1);
      attempts++;
    }
    
    // Fallback: return original date if no working day found
    return date;
  }
}

/**
 * Calculate next recurrence date based on type and rule
 * Now includes working day adjustment based on organization settings
 */
export const calculateNextRecurrenceDate = async (
  currentDate: Date,
  recurrenceType: string,
  rule: RecurrenceRule | null,
  organizationId: string | null = null
): Promise<Date | null> => {
  if (!recurrenceType || recurrenceType === 'none' || !rule) {
    return null;
  }

  const interval = rule.interval || 1;
  let nextDate: Date | null = null;

  // Normalize currentDate to UTC midnight for consistency
  const currentYear = currentDate.getUTCFullYear();
  const currentMonth = currentDate.getUTCMonth();
  const currentDay = currentDate.getUTCDate();
  const normalizedCurrent = new Date(Date.UTC(currentYear, currentMonth, currentDay, 0, 0, 0, 0));

  switch (recurrenceType) {
    case 'daily':
      nextDate = addDays(normalizedCurrent, interval);
      break;

    case 'weekly':
      // For weekly, we need to find the next occurrence based on weekdays and interval
      if (rule.weekdays && rule.weekdays.length > 0) {
        const weekdayMap: { [key: string]: number } = {
          'MO': 1, 'TU': 2, 'WE': 3, 'TH': 4, 'FR': 5, 'SA': 6, 'SU': 0
        };
        
        // Convert weekday names to numbers
        const targetWeekdays = rule.weekdays
          .map(w => weekdayMap[w])
          .filter(w => w !== undefined)
          .sort((a, b) => a - b);
        
        if (targetWeekdays.length === 0) {
          // Fallback if no valid weekdays
          nextDate = addWeeks(normalizedCurrent, interval);
          break;
        }
        
        // Start searching from the next day
        let candidateDate = addDays(normalizedCurrent, 1);
        const currentDayOfWeek = normalizedCurrent.getUTCDay();
        
        // Calculate how many weeks we need to advance
        // Find the first matching weekday in the current week (after today)
        let firstMatchInCurrentWeek: Date | null = null;
        for (let i = 1; i <= 7; i++) {
          const checkDate = addDays(normalizedCurrent, i);
          const dayOfWeek = checkDate.getUTCDay();
          if (targetWeekdays.includes(dayOfWeek)) {
            firstMatchInCurrentWeek = checkDate;
            break;
          }
        }
        
        if (firstMatchInCurrentWeek) {
          // Found a match in current week
          if (interval === 1) {
            nextDate = firstMatchInCurrentWeek;
          } else {
            // For intervals > 1, we need to find the weekday in the Nth week
            // Calculate which week we're in relative to a reference point
            const weeksFromStart = Math.floor(
              (firstMatchInCurrentWeek.getTime() - normalizedCurrent.getTime()) / (1000 * 60 * 60 * 24 * 7)
            );
            
            if (weeksFromStart < interval) {
              // Need to advance to the interval-th week
              const weeksToAdd = interval - weeksFromStart;
              nextDate = addWeeks(firstMatchInCurrentWeek, weeksToAdd);
              
              // Ensure we're on the correct weekday
              const targetWeekday = targetWeekdays[0]; // Use first weekday as primary
              const dayOfWeek = nextDate.getUTCDay();
              const daysToAdjust = (targetWeekday - dayOfWeek + 7) % 7;
              if (daysToAdjust > 0) {
                nextDate = addDays(nextDate, daysToAdjust);
              }
            } else {
              nextDate = firstMatchInCurrentWeek;
            }
          }
        } else {
          // No match in current week, search in next interval weeks
          const maxAttempts = interval * 14; // Enough for any reasonable interval
          let attempts = 0;
          
          while (attempts < maxAttempts) {
            const dayOfWeek = candidateDate.getUTCDay();
            
            if (targetWeekdays.includes(dayOfWeek)) {
              // Check if this is in the correct interval week
              const weeksDiff = Math.floor(
                (candidateDate.getTime() - normalizedCurrent.getTime()) / (1000 * 60 * 60 * 24 * 7)
              );
              
              if (weeksDiff >= interval && weeksDiff % interval === 0) {
                nextDate = candidateDate;
                break;
              }
            }
            
            candidateDate = addDays(candidateDate, 1);
            attempts++;
          }
          
          // Fallback: if still no match, use interval-based calculation
          if (!nextDate) {
            const baseWeek = addWeeks(normalizedCurrent, interval);
            // Find the first target weekday in that week
            for (let i = 0; i < 7; i++) {
              const checkDate = addDays(baseWeek, i);
              const dayOfWeek = checkDate.getUTCDay();
              if (targetWeekdays.includes(dayOfWeek)) {
                nextDate = checkDate;
                break;
              }
            }
            
            // Final fallback
            if (!nextDate) {
              nextDate = addWeeks(normalizedCurrent, interval);
            }
          }
        }
      } else {
        // No weekdays specified, use simple interval-based weekly
        nextDate = addWeeks(normalizedCurrent, interval);
      }
      break;

    case 'monthly':
      // For monthly, we need to handle the day of month correctly
      
      if (rule.monthlyDay) {
        const targetDay = rule.monthlyDay;
        let targetYear = currentYear;
        let targetMonth = currentMonth;
        
        // Check if target day hasn't passed in current month
        // If it has passed, advance by interval months
        if (currentDay < targetDay) {
          // Target day is still in current month - use current month if interval is 1
          // Otherwise, we need to check if we should use current month or advance
          if (interval === 1) {
            targetMonth = currentMonth; // Use current month
          } else {
            // For interval > 1, we need to advance by (interval - 1) months
            // because we're already in the current month
            const advanceDate = addMonths(normalizedCurrent, interval - 1);
            targetYear = advanceDate.getUTCFullYear();
            targetMonth = advanceDate.getUTCMonth();
          }
        } else {
          // Target day has passed, advance by interval months
          const nextMonthDate = addMonths(normalizedCurrent, interval);
          targetYear = nextMonthDate.getUTCFullYear();
          targetMonth = nextMonthDate.getUTCMonth();
        }
        
        // Ensure the day exists in the target month
        const daysInMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
        const day = Math.min(targetDay, daysInMonth);
        
        // Create date in UTC to avoid timezone issues
        nextDate = new Date(Date.UTC(targetYear, targetMonth, day, 0, 0, 0, 0));
      } else {
        // No specific day, just add interval months
        nextDate = addMonths(normalizedCurrent, interval);
      }
      break;

    default:
      return null;
  }

  if (!nextDate) return null;

  // Normalize nextDate to UTC midnight for consistency
  const nextYear = nextDate.getUTCFullYear();
  const nextMonth = nextDate.getUTCMonth();
  const nextDay = nextDate.getUTCDate();
  const normalizedNext = new Date(Date.UTC(nextYear, nextMonth, nextDay, 0, 0, 0, 0));

  // Adjust to working day based on recurrence type
  // Note: We adjust the date but the pattern calculation should use the original calculated date
  // This adjustment is for display/storage purposes only
  if (organizationId) {
    return await adjustToWorkingDay(normalizedNext, recurrenceType, organizationId);
  }

  return normalizedNext;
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
 * Helper function to safely get organizationId from a task's relations
 */
function getTaskOrganizationId(task: {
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
 * Create a new task instance from a recurring task
 */
export const createRecurringTaskInstance = async (
  parentTask: Task & {
    // Creator is optional since we removed it from the include to avoid null errors
    creator?: { id: string; name: string; email: string; organizationId: string | null } | null;
    department?: { organizationId: string | null } | null;
    project?: { organizationId: string | null } | null;
  }
): Promise<Task | null> => {
  try {
    // Ensure creatorId exists (should be filtered out before calling this, but double-check)
    if (!parentTask.creatorId) {
      console.warn(`[Recurring Tasks] Cannot create instance for task ${parentTask.id}: missing creatorId`);
      return null;
    }

    const rule = parseRecurrenceRule(parentTask.recurrenceRule || null);
    
    if (!rule || !shouldContinueRecurrence(rule, 0)) {
      return null;
    }

    // Calculate dates for the new instance
    const now = new Date();
    // Normalize to UTC midnight for consistency
    const nowYear = now.getUTCFullYear();
    const nowMonth = now.getUTCMonth();
    const nowDay = now.getUTCDate();
    const normalizedNow = new Date(Date.UTC(nowYear, nowMonth, nowDay, 0, 0, 0, 0));

    // Keep scheduled date for calculating next recurrence (but don't use as startDate)
    const scheduledDate = parentTask.nextRecurrenceDate 
      ? new Date(parentTask.nextRecurrenceDate) 
      : (parentTask.startDate ? new Date(parentTask.startDate) : normalizedNow);
    
    // Normalize scheduledDate to UTC midnight
    const scheduledYear = scheduledDate.getUTCFullYear();
    const scheduledMonth = scheduledDate.getUTCMonth();
    const scheduledDay = scheduledDate.getUTCDate();
    const normalizedScheduled = new Date(Date.UTC(scheduledYear, scheduledMonth, scheduledDay, 0, 0, 0, 0));
    
    const baseDueDate = parentTask.dueDate ? new Date(parentTask.dueDate) : null;

    // ✅ Use durationDays from recurrence rule if available
    let durationDays = rule.durationDays;
    
    // For daily recurring tasks: default to 1 day if not specified
    if (!durationDays && parentTask.recurrenceType === 'daily') {
      durationDays = 1;
    }
    
    // For weekly/monthly/yearly: try to calculate from parent task dates as fallback
    // (Frontend validation should ensure durationDays is provided, but this is a safety net)
    if (!durationDays && scheduledDate && baseDueDate) {
      durationDays = Math.ceil((baseDueDate.getTime() - scheduledDate.getTime()) / (1000 * 60 * 60 * 24));
    }
    
    // For weekly/monthly/yearly: if still no durationDays, throw error
    // This should be caught by frontend validation, but backend should also enforce it
    if (!durationDays && parentTask.recurrenceType && parentTask.recurrenceType !== 'daily' && parentTask.recurrenceType !== 'none') {
      throw new Error(`Task Completion Duration is required for ${parentTask.recurrenceType} recurring tasks. Please specify durationDays in the recurrence rule.`);
    }

    // Get organizationId from relations (creator might not be included, but getTaskOrganizationId handles that)
    const organizationId = getTaskOrganizationId(parentTask);

    // ✅ For the new instance, use the actual creation date (when task recurs) as the startDate
    // This ensures the task starts on the date it was created, not the scheduled date
    const newStartDate = normalizedNow; // Use creation date, not scheduled date
    
    // ✅ Calculate due date based on the new startDate (creation date)
    // Ensure we always have a due date - if durationDays is still not set, default to 1 day as last resort
    const finalDurationDays = durationDays && durationDays > 0 ? durationDays : 1;
    let newDueDate = addDays(newStartDate, finalDurationDays);

    // Adjust due date if it falls on a non-working day
    if (newDueDate && organizationId) {
      newDueDate = await adjustToWorkingDay(
        newDueDate,
        parentTask.recurrenceType || 'none',
        organizationId
      );
    }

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
        projectId: parentTask.projectId,
        folderId: parentTask.folderId,
        startDate: newStartDate,
        dueDate: newDueDate,
        recurrenceType: parentTask.recurrenceType,
        recurrenceRule: parentTask.recurrenceRule,
        parentTaskId: parentTask.id,
        // Calculate next recurrence date for this new instance (child instances can also recur)
        // Use scheduled date to calculate next occurrence (not newStartDate)
        nextRecurrenceDate: await calculateNextRecurrenceDate(
          normalizedScheduled,
          parentTask.recurrenceType || 'none',
          rule,
          organizationId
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

    // Copy checklist items from parent task to child instance
    const parentChecklistItems = await prisma.checklistItem.findMany({
      where: { taskId: parentTask.id },
    });

    // Safety: keep only user IDs that still exist to avoid FK failures during cloning
    const candidateUserIds = new Set<string>();
    candidateUserIds.add(parentTask.creatorId);
    for (const item of parentChecklistItems) {
      if (item.userId) candidateUserIds.add(item.userId);
      if (item.assigneeId) candidateUserIds.add(item.assigneeId);
    }

    // Copy parent subtasks (template breakdown) to recurring child task
    const parentSubtasks = await prisma.subtask.findMany({
      where: { parentTaskId: parentTask.id },
      include: {
        checklistItems: {
          orderBy: { orderIndex: 'asc' },
        },
        blockedBy: {
          select: {
            dependsOnId: true,
            type: true,
            createdById: true,
          },
        },
      },
      orderBy: { orderIndex: 'asc' },
    });

    for (const subtask of parentSubtasks) {
      if (subtask.createdById) candidateUserIds.add(subtask.createdById);
      if (subtask.assigneeId) candidateUserIds.add(subtask.assigneeId);
      for (const checklistItem of subtask.checklistItems) {
        if (checklistItem.createdById) candidateUserIds.add(checklistItem.createdById);
        if (checklistItem.assigneeId) candidateUserIds.add(checklistItem.assigneeId);
      }
      for (const dependency of subtask.blockedBy) {
        if (dependency.createdById) candidateUserIds.add(dependency.createdById);
      }
    }

    const existingUsers = await prisma.user.findMany({
      where: { id: { in: Array.from(candidateUserIds) } },
      select: { id: true },
    });
    const existingUserIds = new Set(existingUsers.map((u) => u.id));
    const resolveRequiredUserId = (userId: string | null | undefined): string =>
      userId && existingUserIds.has(userId) ? userId : parentTask.creatorId;
    const resolveOptionalUserId = (userId: string | null | undefined): string | null =>
      userId && existingUserIds.has(userId) ? userId : null;

    for (const item of parentChecklistItems) {
      await prisma.checklistItem.create({
        data: {
          taskId: newTask.id,
          userId: resolveRequiredUserId(item.userId), // Keep creator when valid; fallback to parent creator
          title: item.title,
          description: item.description,
          completed: false,
          assigneeId: resolveOptionalUserId(item.assigneeId),
        },
      });
    }

    if (parentSubtasks.length > 0) {
      const oldToNewSubtaskId = new Map<string, string>();

      for (const parentSubtask of parentSubtasks) {
        // Keep subtask schedule relative to parent task start date
        const subtaskStartDate =
          parentSubtask.startDate && parentTask.startDate
            ? addDays(newStartDate, differenceInDays(parentSubtask.startDate, parentTask.startDate))
            : null;

        const subtaskDueDate =
          parentSubtask.dueDate && parentTask.startDate
            ? addDays(newStartDate, differenceInDays(parentSubtask.dueDate, parentTask.startDate))
            : null;

        const newSubtask = await prisma.subtask.create({
          data: {
            parentTaskId: newTask.id,
            title: parentSubtask.title,
            description: parentSubtask.description,
            status: 'pending',
            priority: parentSubtask.priority,
            assigneeId: resolveOptionalUserId(parentSubtask.assigneeId),
            createdById: resolveRequiredUserId(parentSubtask.createdById),
            startDate: subtaskStartDate,
            dueDate: subtaskDueDate,
            estimatedHours: parentSubtask.estimatedHours,
            orderIndex: parentSubtask.orderIndex,
            organizationId: parentSubtask.organizationId,
          },
        });

        oldToNewSubtaskId.set(parentSubtask.id, newSubtask.id);

        // Copy subtask checklist template items (reset completion state)
        for (const checklistItem of parentSubtask.checklistItems) {
          await prisma.subtaskChecklistItem.create({
            data: {
              subtaskId: newSubtask.id,
              title: checklistItem.title,
              description: checklistItem.description,
              completed: false,
              completedAt: null,
              completedBy: null,
              assigneeId: resolveOptionalUserId(checklistItem.assigneeId),
              createdById: resolveRequiredUserId(checklistItem.createdById),
              orderIndex: checklistItem.orderIndex,
            },
          });
        }
      }

      // Recreate subtask dependencies using remapped IDs
      for (const parentSubtask of parentSubtasks) {
        const newSubtaskId = oldToNewSubtaskId.get(parentSubtask.id);
        if (!newSubtaskId) continue;

        for (const dependency of parentSubtask.blockedBy) {
          const newDependsOnId = oldToNewSubtaskId.get(dependency.dependsOnId);
          if (!newDependsOnId) continue;

          await prisma.subtaskDependency.create({
            data: {
              subtaskId: newSubtaskId,
              dependsOnId: newDependsOnId,
              type: dependency.type,
              createdById: resolveRequiredUserId(dependency.createdById),
            },
          });
        }
      }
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
    // Normalize to UTC midnight for consistency
    const nowYear = now.getUTCFullYear();
    const nowMonth = now.getUTCMonth();
    const nowDay = now.getUTCDate();
    const normalizedNow = new Date(Date.UTC(nowYear, nowMonth, nowDay, 0, 0, 0, 0));

    // Find all tasks with recurrence that are due today or in the past
    // Only process parent tasks (not child instances)
    // Note: Fetch all and filter in JavaScript because Prisma queries don't work well with MongoDB
    const validRecurrenceTypes = ['daily', 'weekly', 'monthly', 'yearly'];
    // Fetch all tasks with recurrenceType (without creator include to avoid null errors)
    const allRecurringTasksRaw = await prisma.task.findMany({
      where: {
        recurrenceType: { not: null },
        status: { not: 'rejected' },
        ...({ recurrenceActive: true } as any), // ✅ Only process active recurring tasks
      },
      include: {
        creator: {
          select: {
            organizationId: true
          }
        },
        department: {
          select: {
            organizationId: true
          }
        },
        project: {
          select: {
            organizationId: true
          }
        },
      },
    });

    // Filter in JavaScript for valid recurrence types, parent tasks, due dates, and non-null creatorId
    const recurringTasks = allRecurringTasksRaw.filter(task => {
      // Only process parent tasks (not child instances)
      if (task.parentTaskId !== null) {
        return false;
      }
      // ✅ Only process active recurring tasks (soft delete check)
      if ((task as any).recurrenceActive === false) {
        return false;
      }
      // Filter out tasks with null creatorId (can't create instances without a creator)
      if (!task.creatorId) {
        return false;
      }
      // Check valid recurrence type
      if (!task.recurrenceType || !validRecurrenceTypes.includes(task.recurrenceType)) {
        return false;
      }
      // Check if due date is today or in the past
      if (!task.nextRecurrenceDate) {
        return false;
      }
      const nextDate = new Date(task.nextRecurrenceDate);
      // Normalize to UTC midnight
      const nextYear = nextDate.getUTCFullYear();
      const nextMonth = nextDate.getUTCMonth();
      const nextDay = nextDate.getUTCDate();
      const normalizedNext = new Date(Date.UTC(nextYear, nextMonth, nextDay, 0, 0, 0, 0));
      return normalizedNext <= normalizedNow;
    });

    let createdCount = 0;
    let skippedCount = 0;
    let errorCount = 0;

    for (const task of recurringTasks) {
      try {
        const rule = parseRecurrenceRule(task.recurrenceRule || null);
        
        if (!rule) {
          console.warn(`[Recurring Tasks] Task ${task.id} has invalid recurrenceRule. Skipping.`);
          skippedCount++;
          continue;
        }

        // Get organizationId from relations
        const organizationId = getTaskOrganizationId(task as any);

        // ✅ Check if the scheduled date is a working day
        // Always use the scheduled date (nextRecurrenceDate) to maintain pattern consistency
        // Even if it's in the past, we should use it (cron should have run earlier)
        const scheduledDate = task.nextRecurrenceDate 
          ? new Date(task.nextRecurrenceDate)
          : normalizedNow;
        
        // Normalize to UTC midnight
        const scheduledYear = scheduledDate.getUTCFullYear();
        const scheduledMonth = scheduledDate.getUTCMonth();
        const scheduledDay = scheduledDate.getUTCDate();
        const normalizedScheduled = new Date(Date.UTC(scheduledYear, scheduledMonth, scheduledDay, 0, 0, 0, 0));
        
        // Use scheduled date (maintains pattern even if cron was delayed)
        const targetDate = normalizedScheduled;
        
        // Check if target date is a working day
        if (organizationId) {
          const isWorkingDay = await isValidWorkingDay(targetDate, organizationId);
          
          if (!isWorkingDay) {
            // Skip creating instance on non-working day
            // Update nextRecurrenceDate to the next working day
            // For daily: move forward, for others: move forward as well (to avoid missing the occurrence)
            const nextWorkingDate = await adjustToWorkingDay(
              addDays(targetDate, 1), // Start checking from next day
              task.recurrenceType || 'none',
              organizationId
            );
            
            if (nextWorkingDate) {
              const currentTask = await prisma.task.findUnique({
                where: { id: task.id },
                select: { updatedAt: true },
              });
              
              await prisma.task.update({
                where: { id: task.id },
                data: {
                  nextRecurrenceDate: nextWorkingDate,
                  updatedAt: currentTask?.updatedAt, // Preserve original updatedAt
                },
              });
              
              console.log(`[Recurring Tasks] Task ${task.id} skipped on non-working day ${format(targetDate, 'yyyy-MM-dd')}, rescheduled to ${format(nextWorkingDate, 'yyyy-MM-dd')}`);
            }
            
            skippedCount++;
            continue; // Skip creating instance on non-working day
          }
        }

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
        const targetDateForDuplicate = task.nextRecurrenceDate || task.startDate;
        if (targetDateForDuplicate) {
          const dupDate = new Date(targetDateForDuplicate);
          // Normalize to UTC midnight
          const dupYear = dupDate.getUTCFullYear();
          const dupMonth = dupDate.getUTCMonth();
          const dupDay = dupDate.getUTCDate();
          const dateStart = new Date(Date.UTC(dupYear, dupMonth, dupDay, 0, 0, 0, 0));
          const dateEnd = new Date(Date.UTC(dupYear, dupMonth, dupDay, 23, 59, 59, 999));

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
            // Get organizationId from relations
            const organizationId = getTaskOrganizationId(task as any);
            
            // Still update nextRecurrenceDate to prevent reprocessing
            // Use the scheduled date (nextRecurrenceDate) to maintain pattern
            const baseDate = task.nextRecurrenceDate 
              ? new Date(task.nextRecurrenceDate)
              : normalizedNow;
            
            // Normalize to UTC midnight
            const baseYear = baseDate.getUTCFullYear();
            const baseMonth = baseDate.getUTCMonth();
            const baseDay = baseDate.getUTCDate();
            const normalizedBase = new Date(Date.UTC(baseYear, baseMonth, baseDay, 0, 0, 0, 0));
            
            const nextDate = await calculateNextRecurrenceDate(
              normalizedBase,
              task.recurrenceType || 'none',
              rule,
              organizationId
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

        // Create new instance (only if we reach here, meaning it's a working day)
        const newTask = await createRecurringTaskInstance(task as any);

        if (newTask) {
          createdCount++;

          // Get organizationId from relations
          const organizationId = getTaskOrganizationId(task as any);

          // Update parent task's next recurrence date
          // ✅ CRITICAL FIX: Use the scheduledDate (original nextRecurrenceDate) to maintain pattern
          // Using instanceStartDate (creation date) causes pattern drift
          const scheduledDate = task.nextRecurrenceDate 
            ? new Date(task.nextRecurrenceDate)
            : (task.startDate ? new Date(task.startDate) : new Date());
          
          // Normalize to UTC midnight
          const scheduledYear = scheduledDate.getUTCFullYear();
          const scheduledMonth = scheduledDate.getUTCMonth();
          const scheduledDay = scheduledDate.getUTCDate();
          const normalizedScheduled = new Date(Date.UTC(scheduledYear, scheduledMonth, scheduledDay, 0, 0, 0, 0));
          
          const nextDate = await calculateNextRecurrenceDate(
            normalizedScheduled,
            task.recurrenceType || 'none',
            rule,
            organizationId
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
      } catch (error) {
        console.error(`[Recurring Tasks] Error processing task ${task.id}:`, error);
        errorCount++;
        // Continue processing other tasks even if one fails
      }
    }

    return createdCount;
  } catch (error) {
    console.error('Error processing recurring tasks:', error);
    return 0;
  }
};

