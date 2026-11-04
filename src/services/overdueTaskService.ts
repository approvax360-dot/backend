import prisma from '../database';
import { notifyTaskOverdue } from './notificationService';
import { onMomentumTaskOverdue } from './momentumEvents';

/**
 * Reset overdue status for tasks that have been extended
 * This fixes tasks that were marked overdue but now have future due dates
 */
export const resetInvalidOverdueTasks = async (io?: any): Promise<number> => {
  try {
    const now = new Date();
    const todayUTC = new Date(Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      0, 0, 0, 0
    ));

    // Find all tasks currently marked as overdue
    const overdueTasks = await prisma.task.findMany({
      where: {
        status: 'overdue',
        dueDate: {
          not: null
        }
      },
      include: {
        assignee: {
          select: { id: true, name: true, email: true }
        }
      }
    });

    let resetCount = 0;

    for (const task of overdueTasks) {
      if (!task.dueDate || !task.creatorId) continue;

      // Normalize due date to UTC midnight
      const dueDateUTC = new Date(Date.UTC(
        task.dueDate.getUTCFullYear(),
        task.dueDate.getUTCMonth(),
        task.dueDate.getUTCDate(),
        0, 0, 0, 0
      ));

      // If due date is today or in the future, reset status
      if (dueDateUTC >= todayUTC) {
        try {
          // Find previous status from activity logs
          const previousStatusActivity = await prisma.taskActivity.findFirst({
            where: {
              taskId: task.id,
              fieldName: 'status',
              action: 'status_changed',
              NOT: {
                newValue: 'overdue'
              }
            },
            orderBy: {
              createdAt: 'desc'
            }
          });

          // Determine the appropriate status to restore
          let restoredStatus = 'open';
          if (previousStatusActivity && previousStatusActivity.newValue) {
            const previousStatus = previousStatusActivity.newValue;
            if (['open', 'in_progress'].includes(previousStatus)) {
              restoredStatus = previousStatus;
            }
          }

          // Update task status
          await prisma.task.update({
            where: { id: task.id },
            data: { status: restoredStatus }
          });

          // Create activity log
          try {
            await prisma.taskActivity.create({
              data: {
                taskId: task.id,
                userId: task.creatorId,
                action: 'status_changed',
                fieldName: 'status',
                description: `Status automatically reset from Overdue to ${restoredStatus === 'in_progress' ? 'In Progress' : 'Open'} because due date is now in the future`,
                oldValue: 'overdue',
                newValue: restoredStatus
              }
            });
          } catch (error) {
            console.log(`Could not create activity log for task ${task.id}:`, error);
          }

          resetCount++;
        } catch (error: any) {
          console.error(`[Reset Overdue Tasks] Error resetting task ${task.id}:`, error.message);
          continue;
        }
      }
    }

    return resetCount;
  } catch (error) {
    console.error('Error resetting invalid overdue tasks:', error);
    throw error;
  }
};

/**
 * Update tasks to overdue status if they are past due date
 * and still in open or in_progress status
 */
export const updateOverdueTasks = async (io?: any): Promise<number> => {
  try {
    const now = new Date();
    const todayUTC = new Date(Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      0, 0, 0, 0
    ));

    // Find tasks that might be overdue (due date exists and status allows)
    // Note: We filter out null creatorId after the query since Prisma doesn't support not: null directly
    // We don't include creator relation to avoid Prisma errors when creatorId is null
    const allTasks = await prisma.task.findMany({
      where: {
        status: {
          in: ['open', 'in_progress']
        },
        dueDate: {
          not: null  // Must have a due date
        },
        // Exclude tasks already marked as overdue
        NOT: {
          status: 'overdue'
        }
      },
      include: {
        assignee: {
          select: { id: true, name: true, email: true }
        }
        // Note: We don't include creator relation here because some tasks may have null creatorId
        // and Prisma will error if we try to include a required relation that's null
      }
    });

    // Filter tasks that are actually overdue (due date is BEFORE today, not today)
    // This ensures tasks due today are not marked as overdue
    const tasksToUpdate = allTasks.filter(task => {
      if (!task.creatorId || !task.dueDate) return false;
      
      // Normalize dueDate to start of day in UTC
      const dueDateUTC = new Date(Date.UTC(
        task.dueDate.getUTCFullYear(),
        task.dueDate.getUTCMonth(),
        task.dueDate.getUTCDate(),
        0, 0, 0, 0
      ));
      
      // Only overdue if due date is BEFORE today (strictly less than, not equal)
      return dueDateUTC < todayUTC;
    });

    let updatedCount = 0;

    for (const task of tasksToUpdate) {
      try {
        // Check if task still exists before updating (in case it was deleted)
        const existingTask = await prisma.task.findUnique({
          where: { id: task.id },
          select: { id: true, status: true }
        });

        if (!existingTask) {
          continue;
        }

        // Skip if already marked as overdue (race condition protection)
        if (existingTask.status === 'overdue') {
          continue;
        }

        // Update task status to overdue
        await prisma.task.update({
          where: { id: task.id },
          data: { status: 'overdue' }
        });
      } catch (error: any) {
        // Handle case where task doesn't exist (P2025) or other errors
        if (error.code === 'P2025') {
          continue;
        }
        // Log other errors but continue processing
        console.error(`[Overdue Tasks] Error updating task ${task.id}:`, error.message);
        continue;
      }

      // Create activity log
      try {
        await prisma.taskActivity.create({
          data: {
            taskId: task.id,
            userId: task.creatorId,
            action: 'status_changed',
            fieldName: 'status',
            description: `Task automatically marked as overdue`,
            oldValue: task.status,
            newValue: 'overdue'
          }
        });
      } catch (error) {
        // If TaskActivity fails, just log it
        console.log(`Could not create activity log for task ${task.id}:`, error);
      }

      // Momentum v2: one-time overdue penalty only when attribution is reliable
      const statusBeforeOverdue = task.status;
      setImmediate(() => {
        void onMomentumTaskOverdue({
          taskId: task.id,
          statusBeforeOverdue,
        });
      });

      // Send notification to assignee if exists
      // Note: We only need assigneeId for notification, assignee relation is optional
      if (task.assigneeId) {
        try {
          await notifyTaskOverdue(
            task.assigneeId,
            task.id,
            task.title,
            io
          );
        } catch (error) {
          console.error(`Failed to send overdue notification for task ${task.id}:`, error);
        }
      }

      // Also notify creator if different from assignee
      if (task.creatorId && task.creatorId !== task.assigneeId) {
        try {
          await notifyTaskOverdue(
            task.creatorId,
            task.id,
            task.title,
            io
          );
        } catch (error) {
          console.error(`Failed to send overdue notification to creator for task ${task.id}:`, error);
        }
      }

      updatedCount++;
    }

    // ✅ NEW: Reset overdue status for tasks that have been extended
    // This fixes existing overdue tasks that now have future due dates
    const resetCount = await resetInvalidOverdueTasks(io);
    if (resetCount > 0) {
      console.log(`[Overdue Tasks] Reset ${resetCount} tasks from overdue status (due dates extended)`);
    }

    return updatedCount;
  } catch (error) {
    console.error('Error updating overdue tasks:', error);
    throw error;
  }
};

