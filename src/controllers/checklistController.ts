import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { checkTaskAccess } from '../utils/taskAccessFilter';
import { verifyOrganizationAccess } from '../utils/organizationFilter';
import { buildAuthorizedContext } from '../middleware/authorizedContext';
import { authorizeTask } from '../access/taskAccess';

// Get all checklist items for a task
export const getChecklistItems = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { taskId } = req.params;
    
    // Verify task exists and user has access - use select to exclude subtasksReviewedAt
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: {
        id: true,
        creatorId: true,
        assigneeId: true,
        // Exclude subtasksReviewedAt - not needed for checklist
        creator: { select: { organizationId: true } },
        assignee: { select: { organizationId: true } },
        department: { select: { organizationId: true } },
        project: { select: { organizationId: true } },
      },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Check task access (role-based permissions)
    const userId = req.user!.userId;
    const accessCheck = await checkTaskAccess(req, taskId);
    if (!accessCheck.hasAccess) {
      // Fallback: Allow if user is creator, assignee, or admin
      const isCreator = task.creatorId === userId;
      const isAssignee = task.assigneeId === userId;
      const isAdmin = req.user!.role === 'admin';
      
      if (!isCreator && !isAssignee && !isAdmin) {
        res.status(403).json({ 
          error: accessCheck.reason || 'Access denied' 
        });
        return;
      }
    }

    // Verify organization access
    const taskOrgId = task.creator?.organizationId || 
                      task.assignee?.organizationId || 
                      task.department?.organizationId || 
                      task.project?.organizationId;
    
    const hasOrgAccess = await verifyOrganizationAccess(req, taskOrgId || null);
    if (!hasOrgAccess) {
      // Don't block if user is admin or has direct task access
      const isAdmin = req.user!.role === 'admin';
      const isCreator = task.creatorId === userId;
      const isAssignee = task.assigneeId === userId;
      
      if (!isAdmin && !isCreator && !isAssignee) {
        res.status(403).json({ error: 'Access denied: Task belongs to a different organization' });
        return;
      }
    }
    
    const items = await prisma.checklistItem.findMany({
      where: { taskId },
      include: {
        user: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        completedByUser: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    res.json(items);
  } catch (error: any) {
    console.error('[Checklist] Get checklist items error:', error);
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

    const createDecision = await authorizeTask(
      buildAuthorizedContext(req),
      taskId,
      'edit',
      true,
    );
    if (!createDecision.allowed) {
      res.status(403).json({ error: createDecision.reason });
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

// Update checklist item (toggle completion or update title/assignee/description)
export const updateChecklistItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { itemId } = req.params;
    const { title, completed, assigneeId, description } = req.body;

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
    if (description !== undefined) updateData.description = description?.trim() || null;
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
    
    // Handle completion acknowledgment
    if (completed !== undefined) {
      updateData.completed = completed;
      if (completed && !item.completed) {
        // Marking as completed - set completion timestamp and user
        updateData.completedAt = new Date();
        updateData.completedBy = req.user!.userId;
      } else if (!completed && item.completed) {
        // Marking as incomplete - clear completion data
        updateData.completedAt = null;
        updateData.completedBy = null;
      }
    }

    const updatedItem = await prisma.checklistItem.update({
      where: { id: itemId },
      data: updateData,
      include: {
        user: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        completedByUser: { select: { id: true, name: true, email: true } },
      },
    });

    // Create activity log ONLY for final changes (not intermediate edits)
    // Only log when completion status changes or description is added/updated
    const completionChanged = completed !== undefined && completed !== item.completed;
    const descriptionChanged = description !== undefined && description !== (item.description || '');
    const shouldLog = completionChanged || descriptionChanged;

    if (shouldLog) {
      const action = completionChanged
        ? (completed ? 'checklist_item_completed' : 'checklist_item_uncompleted')
        : 'checklist_item_updated';
      
      let logDescription = '';
      if (completionChanged) {
        logDescription = `Checklist item "${updatedItem.title}" ${completed ? 'completed' : 'marked as incomplete'}`;
        if (description && description.trim()) {
          logDescription += ` with note: "${description.trim()}"`;
        }
      } else if (descriptionChanged) {
        logDescription = `Checklist item "${updatedItem.title}" updated${description && description.trim() ? ` with note: "${description.trim()}"` : ' (note removed)'}`;
      }
      
      await prisma.taskActivity.create({
        data: {
          taskId: item.taskId,
          userId: req.user!.userId,
          action,
          fieldName: 'checklist',
          description: logDescription,
        },
      });
    }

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

// Bulk update checklist items (creates single consolidated activity log)
export const bulkUpdateChecklistItems = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { taskId } = req.params;
    const { itemIds, description, completed } = req.body;

    if (!itemIds || !Array.isArray(itemIds) || itemIds.length === 0) {
      res.status(400).json({ error: 'itemIds array is required and must not be empty' });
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

    // Fetch all items to verify they exist and user has permission
    const items = await prisma.checklistItem.findMany({
      where: {
        id: { in: itemIds },
        taskId: taskId,
      },
      include: { task: true },
    });

    if (items.length !== itemIds.length) {
      res.status(400).json({ error: 'Some checklist items not found' });
      return;
    }

    // Check permissions for all items
    const userId = req.user!.userId;
    const isAdmin = req.user!.role === 'admin';
    const isTaskAssignee = task.assigneeId === userId;
    const isTaskCreator = task.creatorId === userId;

    const hasPermission = items.every(item => {
      const isAssignee = item.assigneeId === userId;
      const isCreator = item.userId === userId;
      return isAssignee || isCreator || isAdmin || isTaskAssignee || isTaskCreator;
    });

    if (!hasPermission) {
      res.status(403).json({ error: 'You do not have permission to update some checklist items' });
      return;
    }

    // Prepare update data
    const updateData: any = {};
    if (description !== undefined) {
      updateData.description = description?.trim() || null;
    }
    if (completed !== undefined) {
      updateData.completed = completed;
      if (completed) {
        updateData.completedAt = new Date();
        updateData.completedBy = userId;
      } else {
        updateData.completedAt = null;
        updateData.completedBy = null;
      }
    }

    // Update all items in a transaction
    const updatedItems = await prisma.$transaction(
      itemIds.map(itemId =>
        prisma.checklistItem.update({
          where: { id: itemId },
          data: updateData,
          include: {
            user: { select: { id: true, name: true, email: true } },
            assignee: { select: { id: true, name: true, email: true } },
            completedByUser: { select: { id: true, name: true, email: true } },
          },
        })
      )
    );

    // Create a SINGLE consolidated activity log for bulk update
    const itemTitles = updatedItems.map(item => item.title).join(', ');
    const action = completed ? 'checklist_items_bulk_completed' : 'checklist_items_bulk_updated';
    const logDescription = `${updatedItems.length} checklist item(s) ${completed ? 'completed' : 'updated'}: ${itemTitles}${description && description.trim() ? ` with note: "${description.trim()}"` : ''}`;

    await prisma.taskActivity.create({
      data: {
        taskId: taskId,
        userId: userId,
        action,
        fieldName: 'checklist',
        description: logDescription,
      },
    });

    res.json(updatedItems);
  } catch (error: any) {
    console.error('Bulk update checklist items error:', error);
    res.status(500).json({ error: 'Failed to bulk update checklist items' });
  }
};


