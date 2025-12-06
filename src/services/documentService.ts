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
    await prisma.taskApprover.create({
      data: {
        taskId: task.id,
        levelOrder: 1,
        approverUserId: agendaItem.reportToId,
        status: 'pending',
      },
    });
  }

  // Update agenda item with task link
  // Check if this task is already linked to another agenda item (safeguard)
  const existingLink = await prisma.agendaItem.findFirst({
    where: { taskId: task.id },
  });
  
  if (existingLink && existingLink.id !== agendaItem.id) {
    console.warn(`Task ${task.id} is already linked to agenda item ${existingLink.id}`);
    // Still update, but log the warning
  }
  
  await prisma.agendaItem.update({
    where: { id: agendaItem.id },
    data: { taskId: task.id },
  });

  return task;
};

