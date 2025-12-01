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
    const tasksToUpdate = await prisma.task.findMany({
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
        },
        // Filter out tasks with null creatorId (required for activity log and relation)
        creatorId: {
          not: null as any  // Type assertion for Prisma compatibility
        }
      },
      include: {
        assignee: {
          select: { id: true, name: true, email: true }
        },
        creator: {
          select: { id: true, name: true, email: true }
        }
      }
    });

    let updatedCount = 0;

    for (const task of tasksToUpdate) {
      // Update task status to overdue
      await prisma.task.update({
        where: { id: task.id },
        data: { status: 'overdue' }
      });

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

