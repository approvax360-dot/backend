import prisma from '../database';
import { addDays, format, startOfDay } from 'date-fns';
import { generateChecklistItems, ChecklistItem } from './erneService';
import { invalidateNotifUnreadForUser } from '../information/cache/tabCache';

export interface ERNETaskCreationResult {
  task: any;
  checklistItems: any[];
}

export interface ERNETaskSlots {
  title: string;
  description: string;
  assigneeId: string;
  dueDate: Date;
  projectId?: string;
  folderId?: string;
  approvalType?: string;
  priority?: string;
  departmentId?: string;
  amount?: number;
  checklistItems?: Array<{ title: string; assigneeId?: string }>;
}

/**
 * Resolve priority value to flagId by looking up flag by name
 * Maps: urgent/high → HIGH flag, medium/low → null (no flag)
 */
async function resolvePriorityToFlagId(priority: string | undefined, organizationId: string): Promise<string | null> {
  if (!priority) return null;
  
  // Map priority values to flag names (matching existing flag system)
  const PRIORITY_FLAG_MAP: Record<string, string | null> = {
    urgent: 'HIGH',      // Use HIGH flag for urgent
    high: 'HIGH',        // Use HIGH flag for high priority
    medium: null,        // Medium = no flag
    low: null,           // Low = no flag
  };

  const flagName = PRIORITY_FLAG_MAP[priority.toLowerCase()];
  if (!flagName) return null;

  // Look up flag by name (same pattern as taskController)
  const flag = await prisma.flag.findUnique({
    where: { name: flagName },
  });

  return flag?.id || null;
}

/**
 * Create a task from ERNE slots (fully populated slots)
 * This is ERNE's dedicated task creation path - NOT using legacy taskController
 */
export async function createTaskFromERNESlots(
  slots: ERNETaskSlots,
  creatorId: string,
  organizationId: string,
  io?: any
): Promise<ERNETaskCreationResult> {
  console.log('[ERNE Task Service] Creating task from slots:', {
    title: slots.title,
    assigneeId: slots.assigneeId,
    dueDate: slots.dueDate,
  });

  // Validate required fields
  if (!slots.title || !slots.assigneeId || !slots.dueDate) {
    throw new Error('Missing required fields: title, assigneeId, and dueDate are required');
  }

  // Adjust due date to working day if needed
  const adjustedDueDate = await getNextWorkingDay(slots.dueDate, organizationId);

  // Resolve priority to flagId (priority field doesn't exist in Prisma client, use flagId instead)
  const flagId = await resolvePriorityToFlagId(slots.priority, organizationId);

  // Prepare task data
  const taskData: any = {
    title: slots.title.trim(),
    description: slots.description?.trim() || null,
    creatorId,
    organizationId: organizationId ?? null, // Track B dual-write
    assigneeId: slots.assigneeId,
    dueDate: adjustedDueDate,
    approvalType: slots.approvalType || '360',
    // priority: slots.priority || 'medium', // REMOVED - not in Prisma client TaskUncheckedCreateInput
    flagId: flagId, // MAPPED from priority (urgent/high → HIGH flag, medium/low → null)
    status: 'open',
    projectId: slots.projectId || null,
    folderId: slots.folderId || null,
    departmentId: slots.departmentId || null,
    amount: slots.amount || null,
  };

  // Verify which Prisma client is being used
  console.log('[PRISMA CLIENT PATH]', require.resolve('@prisma/client'));

  // Create task
  const task = await prisma.task.create({
    data: taskData,
    include: {
      creator: {
        select: {
          id: true,
          name: true,
          email: true,
        },
      },
      assignee: {
        select: {
          id: true,
          name: true,
          email: true,
        },
      },
      project: {
        select: {
          id: true,
          name: true,
        },
      },
      folder: {
        select: {
          id: true,
          name: true,
        },
      },
    },
  });

  console.log('[ERNE Task Service] Task created:', task.id);

  // Create checklist items if provided
  const createdChecklistItems: any[] = [];
  if (slots.checklistItems && slots.checklistItems.length > 0) {
    for (const item of slots.checklistItems) {
      const checklistItem = await prisma.checklistItem.create({
        data: {
          taskId: task.id,
          organizationId: organizationId ?? null, // Track B dual-write
          userId: creatorId, // FIXED: Added userId
          title: item.title,
          assigneeId: item.assigneeId || slots.assigneeId,
          completed: false,
        },
      });
      createdChecklistItems.push(checklistItem);
    }
    console.log(`[ERNE Task Service] Created ${createdChecklistItems.length} checklist items`);
  }

  // Create task activity
  await prisma.taskActivity.create({
    data: {
      taskId: task.id,
      organizationId: organizationId ?? null, // Track B dual-write
      userId: creatorId,
      action: 'created',
      description: `Task created via ERNE: ${task.title}`, // FIXED: Changed from details to description
    },
  });

  // Send notification to assignee
  if (task.assigneeId && task.assigneeId !== creatorId) {
    await prisma.notification.create({
      data: {
        userId: task.assigneeId,
        type: 'task_assigned',
        title: 'New Task Assigned',
        message: `"${task.title}" has been assigned to you by ${task.creator.name}`,
        link: `/tasks/${task.id}`,
        metadata: JSON.stringify({ taskId: task.id }),
      },
    });
    invalidateNotifUnreadForUser(task.assigneeId);

    // Emit socket event
    if (io) {
      io.to(task.assigneeId).emit('notification', {
        type: 'task_assigned',
        taskId: task.id,
        message: `New task assigned: ${task.title}`,
      });
    }
  }

  console.log('[ERNE Task Service] Task creation complete');

  return {
    task,
    checklistItems: createdChecklistItems,
  };
}

/**
 * Get next working day (skip weekends and holidays)
 */
async function getNextWorkingDay(date: Date, organizationId: string): Promise<Date> {
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { workingDays: true, holidays: true },
  });

  // FIXED: Handle empty workingDays array properly
  const raw = organization?.workingDays;
  const workingDays = (Array.isArray(raw) && raw.length > 0) ? raw : [1, 2, 3, 4, 5]; // Mon-Fri
  const holidays = organization?.holidays || [];

  let adjustedDate = startOfDay(new Date(date));

  // Keep moving forward until we find a working day
  while (true) {
    const dayOfWeek = adjustedDate.getDay();
    const dateStr = format(adjustedDate, 'yyyy-MM-dd');

    // Check if holiday
    const isHoliday = holidays.some((h: any) => {
      if (typeof h === 'string') return h === dateStr;
      if (h && typeof h === 'object' && 'date' in h) return h.date === dateStr;
      return false;
    });

    if (isHoliday) {
      adjustedDate = addDays(adjustedDate, 1);
      continue;
    }

    // Check if working day
    if (!workingDays.includes(dayOfWeek)) {
      adjustedDate = addDays(adjustedDate, 1);
      continue;
    }

    // Found a working day
    break;
  }

  return adjustedDate;
}
