import prisma from '../database';
import { Document, AgendaItem } from '@prisma/client';

/**
 * Create a task from an action item in a MOM document
 */
export const createTaskFromActionItem = async (
  agendaItem: AgendaItem,
  document: Document,
  userId: string
): Promise<any> => {
  // Only create if it's an action item and assignee exists
  if (agendaItem.category !== 'action_item' || !agendaItem.assignedToId) {
    return null;
  }

  // CHECK: If a task already exists for this agenda item, return it instead of creating a new one
  if (agendaItem.taskId) {
    // Task already exists, fetch and return it
    const existingTask = await prisma.task.findUnique({
      where: { id: agendaItem.taskId },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: true,
        project: { select: { id: true, name: true, color: true } },
      },
    });
    
    if (existingTask) {
      console.log(`Task ${existingTask.id} already exists for agenda item ${agendaItem.id}, skipping creation`);
      return existingTask;
    }
  }

  // Additional safeguard: Check if a task with this sourceAgendaItemId already exists
  const existingTaskBySource = await prisma.task.findFirst({
    where: {
      sourceAgendaItemId: agendaItem.id,
    },
  });

  if (existingTaskBySource) {
    console.log(`Task ${existingTaskBySource.id} already exists for agenda item ${agendaItem.id} via sourceAgendaItemId, updating agenda item link`);
    
    // Update agenda item to link to existing task
    await prisma.agendaItem.update({
      where: { id: agendaItem.id },
      data: { taskId: existingTaskBySource.id },
    });
    
    return existingTaskBySource;
  }

  // Get document with department info
  const docWithDept = await prisma.document.findUnique({
    where: { id: document.id },
    select: { departmentId: true, projectId: true },
  });

  // Parse due date
  let parsedDueDate: Date | null = null;
  if (agendaItem.dueDate) {
    parsedDueDate = new Date(agendaItem.dueDate);
  }

  // Determine approval type: 'specific' if reportToId exists, otherwise '360'
  const approvalType = agendaItem.reportToId ? 'specific' : '360';

  // Create task with MOM context
  const task = await prisma.task.create({
    data: {
      title: agendaItem.title,
      description: `Action item from MOM: ${document.title}\n\n${agendaItem.description || ''}`,
      creatorId: userId,
      assigneeId: agendaItem.assignedToId,
      dueDate: parsedDueDate,
      startDate: document.meetingDate || new Date(),
      status: 'open',
      approvalType,
      departmentId: docWithDept?.departmentId || null,
      projectId: docWithDept?.projectId || null,
      // Link back to MOM
      sourceDocumentId: document.id,
      sourceAgendaItemId: agendaItem.id,
    },
  });

  // Create approver if reportToId is specified
  if (agendaItem.reportToId && approvalType === 'specific') {
    // Check if approver already exists to prevent duplicates
    const existingApprover = await prisma.taskApprover.findFirst({
      where: {
        taskId: task.id,
        approverUserId: agendaItem.reportToId,
      },
    });

    if (!existingApprover) {
      await prisma.taskApprover.create({
        data: {
          taskId: task.id,
          levelOrder: 1,
          approverUserId: agendaItem.reportToId,
          status: 'pending',
        },
      });
    }
  }

  // Update agenda item with task link
  await prisma.agendaItem.update({
    where: { id: agendaItem.id },
    data: { taskId: task.id },
  });

  return task;
};

