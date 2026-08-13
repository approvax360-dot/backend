import prisma from '../database';
import { Task } from '@prisma/client';
import { addDays, addWeeks, addMonths, parseISO, format, differenceInDays } from 'date-fns';
import { notifyTaskAssigned } from './notificationService';
import {
  addOrganizationWorkingDays,
  adjustDateForRecurrence,
  calculateDueDateWithWorkingDays,
  findNextWorkingDayOnOrAfter,
  isOrganizationWorkingDay,
} from '../utils/workingDaysCalculator';

interface RecurrenceRule {
  interval?: number; // e.g., every 2 days, every 3 weeks
  weekdays?: string[]; // ['MO', 'TU', 'WE', ...] for weekly
  monthlyDay?: number; // Day of month (1-31) for monthly
  ends?: 'never' | 'on_date' | 'after';
  endDate?: string; // ISO date string
  occurrences?: number; // Number of occurrences
  durationDays?: number; // Task completion duration in days (for recurring tasks)
}

const WEEKDAY_MAP: Record<string, number> = {
  MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 0,
};

/** Normalize any date to UTC midnight for consistent comparisons. */
export const normalizeUtcMidnight = (date: Date): Date => {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  return new Date(Date.UTC(year, month, day, 0, 0, 0, 0));
};

/**
 * Weekly with selected weekdays: advance to the next selected day after current.
 * - 1 weekday  → once per week (e.g. Mon → next Mon)
 * - 3 weekdays → each selected day per week (e.g. Mon → Wed → Fri → Mon)
 */
const calculateNextWeeklyDate = (
  normalizedCurrent: Date,
  interval: number,
  targetWeekdays: number[]
): Date => {
  const sorted = [...new Set(targetWeekdays)].sort((a, b) => a - b);

  for (let i = 1; i <= 7; i++) {
    const candidate = addDays(normalizedCurrent, i);
    const dow = candidate.getUTCDay();
    if (!sorted.includes(dow)) continue;

    if (interval === 1) {
      return candidate;
    }

    const weeksDiff = Math.floor(
      (candidate.getTime() - normalizedCurrent.getTime()) / (7 * 24 * 60 * 60 * 1000)
    );
    if (weeksDiff >= interval && weeksDiff % interval === 0) {
      return candidate;
    }
    if (weeksDiff < interval) {
      return addWeeks(candidate, interval - weeksDiff);
    }
  }

  const anchor = addWeeks(normalizedCurrent, interval);
  for (let i = 0; i < 7; i++) {
    const candidate = addDays(anchor, i);
    if (sorted.includes(candidate.getUTCDay())) {
      return candidate;
    }
  }

  return addWeeks(normalizedCurrent, interval);
};

/**
 * After processing an occurrence, find the next scheduled date strictly in the future.
 * Skips missed slots in one step so overdue tasks don't spawn daily instances.
 */
export const findNextFutureRecurrenceDate = async (
  occurrenceDate: Date,
  recurrenceType: string,
  rule: RecurrenceRule,
  organizationId: string | null,
  afterDate: Date
): Promise<Date | null> => {
  const normalizedAfter = normalizeUtcMidnight(afterDate);
  let candidate = normalizeUtcMidnight(occurrenceDate);

  for (let i = 0; i < 400; i++) {
    const next = await calculateNextRecurrenceDate(candidate, recurrenceType, rule, organizationId);
    if (!next) return null;

    const normalizedNext = normalizeUtcMidnight(next);
    if (normalizedNext > normalizedAfter) {
      return normalizedNext;
    }

    if (normalizedNext.getTime() <= candidate.getTime()) {
      candidate = addDays(candidate, 1);
    } else {
      candidate = normalizedNext;
    }
  }

  console.warn(
    `[Recurring Tasks] findNextFutureRecurrenceDate hit iteration limit for ${recurrenceType}`
  );
  return null;
};

/** Last instant of the current UTC month — used to backfill in-progress month occurrences. */
export const getRepairThroughDate = (now: Date = new Date()): Date => {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return new Date(Date.UTC(year, month + 1, 0, 23, 59, 59, 999));
};

/** All scheduled occurrence dates from the first child slot through `throughDate`. */
export const collectOccurrenceDatesUpTo = async (
  startDate: Date,
  recurrenceType: string,
  rule: RecurrenceRule,
  organizationId: string | null,
  throughDate: Date
): Promise<Date[]> => {
  const through = normalizeUtcMidnight(throughDate);
  const dates: Date[] = [];

  let candidate = await calculateNextRecurrenceDate(
    normalizeUtcMidnight(startDate),
    recurrenceType,
    rule,
    organizationId
  );

  for (let guard = 0; candidate && candidate <= through && guard < 400; guard++) {
    dates.push(normalizeUtcMidnight(candidate));
    const next = await calculateNextRecurrenceDate(candidate, recurrenceType, rule, organizationId);
    if (!next || next.getTime() <= candidate.getTime()) {
      break;
    }
    candidate = next;
  }

  return dates;
};

export interface RepairRecurringTasksResult {
  scanned: number;
  repaired: number;
  skipped: number;
  instancesCreated: number;
  details: Array<{
    taskId: string;
    title: string;
    action: 'repaired' | 'skipped';
    reason?: string;
    instancesCreated?: number;
    nextRecurrenceDate?: string | null;
  }>;
}

/**
 * Repair parent recurring tasks that were never scheduled or never fired
 * (e.g. duplicate copies with recurrenceActive=false and null nextRecurrenceDate).
 */
export const repairBrokenRecurringTasks = async (options?: {
  dryRun?: boolean;
  taskId?: string;
  /** Only backfill occurrences on/after this date (UTC). Default: 2026-07-01 */
  fromDate?: Date;
  /** Only backfill occurrences on/before this date (UTC). Default: end of current month */
  toDate?: Date;
  /** When true, skip parents that already had child instances before fromDate. Default: true */
  onlyBrokenParents?: boolean;
}): Promise<RepairRecurringTasksResult> => {
  const dryRun = options?.dryRun ?? false;
  const fromDate = options?.fromDate ?? new Date(Date.UTC(2026, 6, 1));
  const throughDate = options?.toDate ?? getRepairThroughDate();
  const onlyBrokenParents = options?.onlyBrokenParents ?? true;
  const validRecurrenceTypes = ['daily', 'weekly', 'monthly', 'yearly'];

  const where = options?.taskId
    ? { id: options.taskId }
    : {
        recurrenceType: { not: null },
        status: { not: 'rejected' },
      };

  const candidatesRaw = await prisma.task.findMany({
    where,
    include: {
      department: { select: { organizationId: true } },
      project: { select: { organizationId: true } },
      childTasks: { select: { id: true, startDate: true } },
    },
  });

  const candidates = candidatesRaw.filter((task) => task.parentTaskId === null);

  const result: RepairRecurringTasksResult = {
    scanned: candidates.length,
    repaired: 0,
    skipped: 0,
    instancesCreated: 0,
    details: [],
  };

  for (const task of candidates) {
    const detail: RepairRecurringTasksResult['details'][number] = {
      taskId: task.id,
      title: task.title,
      action: 'skipped',
    };

    if (task.parentTaskId) {
      detail.reason = 'child instance';
      result.skipped++;
      result.details.push(detail);
      continue;
    }

    if (!task.recurrenceType || !validRecurrenceTypes.includes(task.recurrenceType)) {
      detail.reason = 'invalid recurrence type';
      result.skipped++;
      result.details.push(detail);
      continue;
    }

    if (!task.startDate) {
      detail.reason = 'missing startDate';
      result.skipped++;
      result.details.push(detail);
      continue;
    }

    const rule = parseRecurrenceRule(task.recurrenceRule || null);
    if (!rule) {
      detail.reason = 'invalid recurrence rule';
      result.skipped++;
      result.details.push(detail);
      continue;
    }

    try {
    let latestRecurrenceActivity: { action: string } | null = null;
    try {
      latestRecurrenceActivity = await prisma.taskActivity.findFirst({
        where: {
          taskId: task.id,
          action: { in: ['recurrence_deactivated', 'recurrence_stopped', 'recurrence_changed'] },
        },
        orderBy: { createdAt: 'desc' },
        select: { action: true },
      });
    } catch {
      // Non-fatal — proceed with repair if activity log is unavailable
    }

    if (task.recurrenceActive === false) {
      if (latestRecurrenceActivity?.action === 'recurrence_deactivated') {
        detail.reason = 'intentionally deactivated';
        result.skipped++;
        result.details.push(detail);
        continue;
      }
      if (latestRecurrenceActivity?.action === 'recurrence_stopped') {
        detail.reason = 'intentionally stopped';
        result.skipped++;
        result.details.push(detail);
        continue;
      }
    }

    const organizationId =
      task.organizationId ?? getTaskOrganizationId(task as any);

    if (onlyBrokenParents) {
      const preExistingChildren = await prisma.task.count({
        where: {
          parentTaskId: task.id,
          createdAt: { lt: fromDate },
        },
      });
      if (preExistingChildren > 0) {
        detail.reason = `parent already had ${preExistingChildren} child(ren) before ${fromDate.toISOString().slice(0, 10)}`;
        result.skipped++;
        result.details.push(detail);
        continue;
      }
    }

    const needsScheduleFix =
      task.recurrenceActive === false || task.nextRecurrenceDate === null;

    const allOccurrenceDates = await collectOccurrenceDatesUpTo(
      task.startDate,
      task.recurrenceType,
      rule,
      organizationId,
      throughDate
    );

    const normalizedFrom = normalizeUtcMidnight(fromDate);
    const occurrenceDates = allOccurrenceDates.filter((d) => d >= normalizedFrom);

    const missingOccurrences: Date[] = [];
    for (const occurrence of occurrenceDates) {
      const exists = await instanceExistsForOccurrence(task.id, occurrence);
      if (!exists) {
        missingOccurrences.push(occurrence);
      }
    }

    if (!needsScheduleFix && missingOccurrences.length === 0) {
      detail.reason = 'already healthy';
      result.skipped++;
      result.details.push(detail);
      continue;
    }

    if (onlyBrokenParents && !needsScheduleFix) {
      detail.reason = 'schedule OK — not a broken parent';
      result.skipped++;
      result.details.push(detail);
      continue;
    }

    if (dryRun) {
      detail.action = 'repaired';
      detail.instancesCreated = missingOccurrences.length;
      detail.reason = `dry-run (${needsScheduleFix ? 'schedule fix + ' : ''}${missingOccurrences.length} instance(s))`;
      result.repaired++;
      result.instancesCreated += missingOccurrences.length;
      result.details.push(detail);
      continue;
    }

      let createdForTask = 0;
      for (const occurrence of missingOccurrences) {
        const created = await createRecurringTaskInstance(task as any, occurrence, { backfill: true });
        if (created) {
          createdForTask++;
        }
      }

      const normalizedNow = normalizeUtcMidnight(new Date());
      const lastOccurrence =
        missingOccurrences.length > 0
          ? missingOccurrences[missingOccurrences.length - 1]
          : occurrenceDates.length > 0
            ? occurrenceDates[occurrenceDates.length - 1]
            : null;

      const anchor =
        lastOccurrence ??
        (task.nextRecurrenceDate ? normalizeUtcMidnight(new Date(task.nextRecurrenceDate)) : null) ??
        (await calculateNextRecurrenceDate(task.startDate, task.recurrenceType, rule, organizationId));

      let nextDate: Date | null = null;
      if (anchor) {
        nextDate = await findNextFutureRecurrenceDate(
          anchor,
          task.recurrenceType,
          rule,
          organizationId,
          normalizedNow
        );
      }

      if (!nextDate && task.startDate) {
        nextDate = await calculateNextRecurrenceDate(
          task.startDate,
          task.recurrenceType,
          rule,
          organizationId
        );
        if (nextDate && nextDate <= normalizedNow) {
          nextDate = await findNextFutureRecurrenceDate(
            nextDate,
            task.recurrenceType,
            rule,
            organizationId,
            normalizedNow
          );
        }
      }

      const updated = await prisma.task.updateMany({
        where: { id: task.id },
        data: {
          recurrenceActive: true,
          nextRecurrenceDate: nextDate,
        },
      });

      if (updated.count === 0) {
        detail.reason = 'task not found during update';
        result.skipped++;
        result.details.push(detail);
        continue;
      }

      detail.action = 'repaired';
      detail.instancesCreated = createdForTask;
      detail.nextRecurrenceDate = nextDate?.toISOString() ?? null;
      result.repaired++;
      result.instancesCreated += createdForTask;
      result.details.push(detail);
    } catch (error) {
      console.error(`[Repair Recurring] Failed for task ${task.id}:`, error);
      detail.reason = `error: ${error instanceof Error ? error.message : String(error)}`;
      result.skipped++;
      result.details.push(detail);
    }
  }

  return result;
};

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

  const normalizedCurrent = normalizeUtcMidnight(currentDate);

  switch (recurrenceType) {
    case 'daily':
      // Next occurrence = Nth working day after current (not N calendar days)
      nextDate = await addOrganizationWorkingDays(
        normalizedCurrent,
        interval,
        organizationId
      );
      break;

    case 'weekly':
      if (rule.weekdays && rule.weekdays.length > 0) {
        const targetWeekdays = rule.weekdays
          .map((w) => WEEKDAY_MAP[w])
          .filter((w) => w !== undefined);

        if (targetWeekdays.length === 0) {
          nextDate = addWeeks(normalizedCurrent, interval);
        } else {
          nextDate = calculateNextWeeklyDate(normalizedCurrent, interval, targetWeekdays);
        }
      } else {
        nextDate = addWeeks(normalizedCurrent, interval);
      }
      break;

    case 'monthly':
      if (rule.monthlyDay) {
        const targetDay = rule.monthlyDay;
        const currentYear = normalizedCurrent.getUTCFullYear();
        const currentMonth = normalizedCurrent.getUTCMonth();
        const currentDay = normalizedCurrent.getUTCDate();
        let targetYear = currentYear;
        let targetMonth = currentMonth;

        if (currentDay < targetDay) {
          if (interval === 1) {
            targetMonth = currentMonth;
          } else {
            const advanceDate = addMonths(normalizedCurrent, interval - 1);
            targetYear = advanceDate.getUTCFullYear();
            targetMonth = advanceDate.getUTCMonth();
          }
        } else {
          const nextMonthDate = addMonths(normalizedCurrent, interval);
          targetYear = nextMonthDate.getUTCFullYear();
          targetMonth = nextMonthDate.getUTCMonth();
        }

        const daysInMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
        const day = Math.min(targetDay, daysInMonth);
        nextDate = new Date(Date.UTC(targetYear, targetMonth, day, 0, 0, 0, 0));
      } else {
        nextDate = addMonths(normalizedCurrent, interval);
      }
      break;

    default:
      return null;
  }

  if (!nextDate) return null;

  const normalizedNext = normalizeUtcMidnight(nextDate);

  // Only daily recurrence adjusts for working days here.
  // Weekly/monthly keep canonical calendar dates; processRecurringTasks handles
  // non-working days at execution time without shifting the stored schedule.
  if (organizationId && recurrenceType === 'daily') {
    return await adjustDateForRecurrence(normalizedNext, recurrenceType, organizationId);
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

  const ends = rule.ends ?? 'never';

  if (ends === 'never') {
    return true;
  }

  if (ends === 'after' && rule.occurrences) {
    return occurrenceCount < rule.occurrences;
  }

  if (ends === 'on_date' && rule.endDate) {
    const endDate = normalizeUtcMidnight(parseISO(rule.endDate));
    const today = normalizeUtcMidnight(new Date());
    return today.getTime() <= endDate.getTime();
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
    creator?: { id: string; name: string; email: string; organizationId: string | null } | null;
    department?: { organizationId: string | null } | null;
    project?: { organizationId: string | null } | null;
  },
  occurrenceDate: Date,
  options?: { backfill?: boolean }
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
    const normalizedNow = normalizeUtcMidnight(now);
    const normalizedOccurrence = normalizeUtcMidnight(occurrenceDate);

    const baseDueDate = parentTask.dueDate ? new Date(parentTask.dueDate) : null;

    // ✅ Use durationDays from recurrence rule if available
    let durationDays = rule.durationDays;
    
    // For daily recurring tasks: default to 1 day if not specified
    if (!durationDays && parentTask.recurrenceType === 'daily') {
      durationDays = 1;
    }
    
    // For weekly/monthly/yearly: try to calculate from parent task dates as fallback
    // (Frontend validation should ensure durationDays is provided, but this is a safety net)
    if (!durationDays && normalizedOccurrence && baseDueDate && parentTask.startDate) {
      const parentStart = normalizeUtcMidnight(new Date(parentTask.startDate));
      durationDays = Math.ceil(
        (baseDueDate.getTime() - parentStart.getTime()) / (1000 * 60 * 60 * 24)
      );
    }
    
    // Weekly/monthly: default to 1 day when missing so legacy rows remain executable.
    // New tasks are rejected at the API layer if durationDays is absent.
    if (
      !durationDays &&
      parentTask.recurrenceType &&
      parentTask.recurrenceType !== 'daily' &&
      parentTask.recurrenceType !== 'none'
    ) {
      durationDays = 1;
      console.warn(
        `[Recurring Tasks] Task ${parentTask.id} missing durationDays; defaulting to 1 for ${parentTask.recurrenceType}`
      );
    }

    // Get organizationId from relations (creator might not be included, but getTaskOrganizationId handles that)
    const organizationId = getTaskOrganizationId(parentTask);

    // For backfill, anchor start/due to the canonical occurrence date.
    const newStartDate = options?.backfill ? normalizedOccurrence : normalizedNow;
    
    // ✅ Calculate due date based on the new startDate (creation date)
    // Ensure we always have a due date - if durationDays is still not set, default to 1 day as last resort
    const finalDurationDays = durationDays && durationDays > 0 ? durationDays : 1;
    let newDueDate = organizationId
      ? await calculateDueDateWithWorkingDays(newStartDate, finalDurationDays, organizationId)
      : addDays(newStartDate, finalDurationDays);

    // Create the new task instance
    const newTask = await prisma.task.create({
      data: {
        title: parentTask.title,
        description: parentTask.description,
        creatorId: parentTask.creatorId,
        // Track B dual-write: persist the org we already derived from the parent.
        // Previously computed but never stored — the one place that would silently
        // manufacture null-org rows after backfill (ARCHITECTURE_BLUEPRINT §5.1).
        organizationId: organizationId,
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
        recurrenceType: null,
        recurrenceRule: null,
        parentTaskId: parentTask.id,
        recurrenceOccurrenceDate: normalizedOccurrence,
        nextRecurrenceDate: null,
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
          organizationId: organizationId, // Track B dual-write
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
          organizationId: organizationId, // Track B dual-write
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

    // Create activity log on child
    await prisma.taskActivity.create({
      data: {
        taskId: newTask.id,
        organizationId: organizationId, // Track B dual-write
        userId: parentTask.creatorId,
        action: 'created',
        fieldName: 'recurrence',
        oldValue: null,
        newValue: 'recurring_instance',
        description: `Recurring task instance created from parent task`,
      },
    });

    // Observable parent-side audit trail
    await prisma.taskActivity.create({
      data: {
        taskId: parentTask.id,
        organizationId: organizationId,
        userId: parentTask.creatorId,
        action: 'recurrence_instance_created',
        fieldName: 'recurrence',
        oldValue: null,
        newValue: newTask.id,
        description: `Recurring instance created for ${format(normalizedOccurrence, 'yyyy-MM-dd')}`,
      },
    });

    if (parentTask.assigneeId && parentTask.assigneeId !== parentTask.creatorId) {
      try {
        await notifyTaskAssigned(
          parentTask.assigneeId,
          newTask.id,
          newTask.title,
          parentTask.creatorId
        );
      } catch (notifyError) {
        console.error('[Recurring Tasks] Failed to notify assignee for new instance:', notifyError);
      }
    }

    return newTask;
  } catch (error) {
    console.error('Error creating recurring task instance:', error);
    return null;
  }
};

/**
 * Update parent nextRecurrenceDate while preserving updatedAt.
 */
const updateParentSchedule = async (taskId: string, nextRecurrenceDate: Date): Promise<void> => {
  const currentTask = await prisma.task.findUnique({
    where: { id: taskId },
    select: { updatedAt: true },
  });

  await prisma.task.update({
    where: { id: taskId },
    data: {
      nextRecurrenceDate,
      updatedAt: currentTask?.updatedAt,
    },
  });
};

/**
 * True if a child instance already exists for this canonical occurrence slot.
 */
const instanceExistsForOccurrence = async (
  parentTaskId: string,
  occurrenceDate: Date
): Promise<boolean> => {
  const normalized = normalizeUtcMidnight(occurrenceDate);
  const dateEnd = new Date(Date.UTC(
    normalized.getUTCFullYear(),
    normalized.getUTCMonth(),
    normalized.getUTCDate(),
    23, 59, 59, 999
  ));

  const existing = await prisma.task.findFirst({
    where: {
      parentTaskId,
      OR: [
        {
          recurrenceOccurrenceDate: {
            gte: normalized,
            lte: dateEnd,
          },
        },
        {
          recurrenceOccurrenceDate: null,
          startDate: {
            gte: normalized,
            lte: dateEnd,
          },
        },
      ],
    },
  });

  return !!existing;
};

export interface ProcessRecurringTasksResult {
  createdCount: number;
  skippedCount: number;
  errorCount: number;
  advancedCount: number;
}

export interface ProcessRecurringTasksOptions {
  /** When set, only process parent tasks in this organization. */
  organizationId?: string | null;
}

/**
 * Process all recurring tasks that are due
 * This should be called by a cron job daily
 */
export const processRecurringTasks = async (
  options?: ProcessRecurringTasksOptions
): Promise<ProcessRecurringTasksResult> => {
  const result: ProcessRecurringTasksResult = {
    createdCount: 0,
    skippedCount: 0,
    errorCount: 0,
    advancedCount: 0,
  };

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
    const validRecurrenceTypes = ['daily', 'weekly', 'monthly'];
    const scopeOrgId = options?.organizationId ?? null;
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
      if (scopeOrgId) {
        const taskOrgId =
          task.organizationId ?? getTaskOrganizationId(task as any);
        if (taskOrgId !== scopeOrgId) {
          return false;
        }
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
      const normalizedNext = normalizeUtcMidnight(new Date(task.nextRecurrenceDate));
      return normalizedNext <= normalizedNow;
    });

    for (const task of recurringTasks) {
      try {
        const rule = parseRecurrenceRule(task.recurrenceRule || null);
        
        if (!rule) {
          console.warn(`[Recurring Tasks] Task ${task.id} has invalid recurrenceRule. Skipping.`);
          result.skippedCount++;
          continue;
        }

        const organizationId = getTaskOrganizationId(task as any);
        const occurrenceDate = normalizeUtcMidnight(
          task.nextRecurrenceDate ? new Date(task.nextRecurrenceDate) : normalizedNow
        );

        // Non-working day: defer creation until the first working day on/after the
        // canonical occurrence, without mutating the stored schedule date.
        let readyToCreate = normalizedNow.getTime() >= occurrenceDate.getTime();
        if (organizationId) {
          const executionDate = (await isOrganizationWorkingDay(occurrenceDate, organizationId))
            ? occurrenceDate
            : normalizeUtcMidnight(
                await findNextWorkingDayOnOrAfter(occurrenceDate, organizationId)
              );
          readyToCreate = normalizedNow.getTime() >= executionDate.getTime();
        }

        if (!readyToCreate) {
          result.skippedCount++;
          continue;
        }

        const childTasksCount = await prisma.task.count({
          where: { parentTaskId: task.id },
        });

        if (!shouldContinueRecurrence(rule, childTasksCount)) {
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
              updatedAt: currentTask?.updatedAt,
            },
          });
          continue;
        }

        const advanceSchedule = async (): Promise<void> => {
          const futureNext = await findNextFutureRecurrenceDate(
            occurrenceDate,
            task.recurrenceType || 'none',
            rule,
            organizationId,
            normalizedNow
          );
          if (futureNext) {
            await updateParentSchedule(task.id, futureNext);
            result.advancedCount++;
          } else {
            console.warn(
              `[Recurring Tasks] Could not compute future nextRecurrenceDate for task ${task.id}`
            );
          }
        };

        if (await instanceExistsForOccurrence(task.id, occurrenceDate)) {
          await advanceSchedule();
          result.skippedCount++;
          continue;
        }

        const newTask = await createRecurringTaskInstance(task as any, occurrenceDate);

        if (newTask) {
          result.createdCount++;
          await advanceSchedule();
        } else if (await instanceExistsForOccurrence(task.id, occurrenceDate)) {
          // Idempotent: another worker or race created the slot
          await advanceSchedule();
          result.skippedCount++;
        } else {
          result.errorCount++;
          console.error(
            `[Recurring Tasks] Failed to create instance for task ${task.id} on ${format(occurrenceDate, 'yyyy-MM-dd')}`
          );
        }
      } catch (error) {
        console.error(`[Recurring Tasks] Error processing task ${task.id}:`, error);
        result.errorCount++;
        // Continue processing other tasks even if one fails
      }
    }

    return result;
  } catch (error) {
    console.error('Error processing recurring tasks:', error);
    return result;
  }
};

