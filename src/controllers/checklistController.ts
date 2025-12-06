import { Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { AuthRequest } from '../middleware/auth';

const prisma = new PrismaClient();

// Get all checklist items for a task
export const getChecklistItems = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { taskId } = req.params;
    
    const items = await prisma.checklistItem.findMany({
      where: { taskId },
      include: {
        user: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    res.json(items);
  } catch (error: any) {
    console.error('Get checklist items error:', error);
    res.status(500).json({ error: 'Failed to fetch checklist items' });
  }
};

// Create a new checklist item
export const createChecklistItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { taskId } = req.params;
    const { title, assigneeId } = req.body;

    if (!title || !title.trim()) {
      res.status(400).json({ error: 'Title is required' });
      return;
    }

    // Verify task exists
    const task = await prisma.task.findUnique({
      where: { id: taskId },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Verify assignee if provided
    if (assigneeId) {
      const assignee = await prisma.user.findUnique({
        where: { id: assigneeId },
      });
      if (!assignee) {
        res.status(400).json({ error: 'Assignee not found' });
        return;
      }
    }

    const item = await prisma.checklistItem.create({
      data: {
        taskId,
        userId: req.user!.userId,
        title: title.trim(),
        assigneeId: assigneeId || null,
      },
      include: {
        user: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
      },
    });

    // Create activity log
    await prisma.taskActivity.create({
      data: {
        taskId,
        userId: req.user!.userId,
        action: 'checklist_item_added',
        fieldName: 'checklist',
        description: `Checklist item "${title.trim()}" added${assigneeId ? ` and assigned to ${item.assignee?.name}` : ''}`,
      },
    });

    res.json(item);
  } catch (error: any) {
    console.error('Create checklist item error:', error);
    res.status(500).json({ error: 'Failed to create checklist item' });
  }
};

// Update checklist item (toggle completion or update title/assignee)
export const updateChecklistItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { itemId } = req.params;
    const { title, completed, assigneeId } = req.body;

    const item = await prisma.checklistItem.findUnique({
      where: { id: itemId },
      include: { task: true },
    });

    if (!item) {
      res.status(404).json({ error: 'Checklist item not found' });
      return;
    }

    // Check permissions: only assignee, creator, or admin can update
    // Note: Rejected tasks can still have checklist items updated by authorized users
    const isAssignee = item.assigneeId === req.user!.userId;
    const isCreator = item.userId === req.user!.userId;
    const isAdmin = req.user!.role === 'admin';
    const isTaskAssignee = item.task.assigneeId === req.user!.userId;
    const isTaskCreator = item.task.creatorId === req.user!.userId;

    if (!isAssignee && !isCreator && !isAdmin && !isTaskAssignee && !isTaskCreator) {
      res.status(403).json({ error: 'You do not have permission to update this checklist item' });
      return;
    }

    const updateData: any = {};
    if (title !== undefined) updateData.title = title.trim();
    if (completed !== undefined) updateData.completed = completed;
    if (assigneeId !== undefined) {
      if (assigneeId) {
        const assignee = await prisma.user.findUnique({ where: { id: assigneeId } });
        if (!assignee) {
          res.status(400).json({ error: 'Assignee not found' });
          return;
        }
      }
      updateData.assigneeId = assigneeId || null;
    }

    const updatedItem = await prisma.checklistItem.update({
      where: { id: itemId },
      data: updateData,
      include: {
        user: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
      },
    });

    // Create activity log
    const action = completed !== undefined 
      ? (completed ? 'checklist_item_completed' : 'checklist_item_uncompleted')
      : 'checklist_item_updated';
    
    await prisma.taskActivity.create({
      data: {
        taskId: item.taskId,
        userId: req.user!.userId,
        action,
        fieldName: 'checklist',
        description: completed !== undefined
          ? `Checklist item "${updatedItem.title}" ${completed ? 'completed' : 'marked as incomplete'}`
          : `Checklist item "${updatedItem.title}" updated`,
      },
    });

    res.json(updatedItem);
  } catch (error: any) {
    console.error('Update checklist item error:', error);
    res.status(500).json({ error: 'Failed to update checklist item' });
  }
};

// Delete checklist item
export const deleteChecklistItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { itemId } = req.params;

    const item = await prisma.checklistItem.findUnique({
      where: { id: itemId },
      include: { task: true },
    });

    if (!item) {
      res.status(404).json({ error: 'Checklist item not found' });
      return;
    }

    // RESTRICTION 1: Only creator can delete checklist items
    const isCreator = item.userId === req.user!.userId;
    if (!isCreator) {
      res.status(403).json({ error: 'Only the creator can delete checklist items' });
      return;
    }

    // RESTRICTION 2: Cannot delete if task has been forwarded (has nodes)
    const taskNodes = await prisma.taskNode.findMany({
      where: { taskId: item.taskId },
    });

    if (taskNodes.length > 0) {
      res.status(403).json({ 
        error: 'Cannot delete checklist item: Task has been forwarded' 
      });
      return;
    }

    await prisma.checklistItem.delete({
      where: { id: itemId },
    });

    // Create activity log
    await prisma.taskActivity.create({
      data: {
        taskId: item.taskId,
        userId: req.user!.userId,
        action: 'checklist_item_deleted',
        fieldName: 'checklist',
        description: `Checklist item "${item.title}" deleted`,
      },
    });

    res.json({ message: 'Checklist item deleted successfully' });
  } catch (error: any) {
    console.error('Delete checklist item error:', error);
    res.status(500).json({ error: 'Failed to delete checklist item' });
  }
};


