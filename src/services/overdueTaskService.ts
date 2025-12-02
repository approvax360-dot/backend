import prisma from '../database';
import { notifyTaskOverdue } from './notificationService';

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

    // Find tasks that should be marked as overdue
    // Note: We filter out null creatorId after the query since Prisma doesn't support not: null directly
    // We don't include creator relation to avoid Prisma errors when creatorId is null
    const allTasks = await prisma.task.findMany({
      where: {
        status: {
          in: ['open', 'in_progress']
        },
        dueDate: {
          lt: todayUTC  // Due date is before today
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

    // Filter out tasks with null creatorId (required for activity log)
    const tasksToUpdate = allTasks.filter(task => task.creatorId !== null);

    let updatedCount = 0;

    for (const task of tasksToUpdate) {
      try {
        // Check if task still exists before updating (in case it was deleted)
        const existingTask = await prisma.task.findUnique({
          where: { id: task.id },
          select: { id: true, status: true }
        });

        if (!existingTask) {
          console.log(`[Overdue Tasks] Task ${task.id} no longer exists, skipping...`);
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
          console.log(`[Overdue Tasks] Task ${task.id} not found, skipping...`);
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

    return updatedCount;
  } catch (error) {
    console.error('Error updating overdue tasks:', error);
    throw error;
  }
};

