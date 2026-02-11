import { Response } from 'express';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';

// ============================================
// ADD CHECKLIST ITEM TO SUBTASK
// ============================================
export const createChecklistItem = async (req: AuthRequest, res: Response) => {
  try {
    const { subtaskId } = req.params;
    const { title, description, assigneeId } = req.body;
    const userId = req.user!.userId;

    if (!title || title.trim() === '') {
      res.status(400).json({ error: 'Checklist item title is required' });
      return;
    }

    // Exclude submittedForReviewAt (stored as string, causes Prisma error)
    const subtask = await prisma.subtask.findUnique({ 
      where: { id: subtaskId },
      select: {
        id: true,
        createdById: true,
        assigneeId: true,
        parentTask: {
          select: {
            id: true,
            creatorId: true,
            assigneeId: true,
          }
        }
      }
    });
    
    if (!subtask) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }

    // Permission check: subtask creator, assignee, parent task creator, or admin
    const canAdd = subtask.createdById === userId || 
                   subtask.assigneeId === userId ||
                   subtask.parentTask.creatorId === userId ||
                   req.user!.role === 'admin';
    
    if (!canAdd) {
      res.status(403).json({ error: 'You do not have permission to add checklist items to this subtask' });
      return;
    }

    // Get current max order index
    const maxOrder = await prisma.subtaskChecklistItem.findFirst({
      where: { subtaskId },
      orderBy: { orderIndex: 'desc' },
      select: { orderIndex: true }
    });

    const newItem = await prisma.subtaskChecklistItem.create({
      data: {
        subtaskId,
        title: title.trim(),
        description: description?.trim() || null,
        assigneeId: assigneeId || null,
        createdById: userId,
        orderIndex: (maxOrder?.orderIndex ?? -1) + 1
      },
      include: {
        assignee: { select: { id: true, name: true, email: true } },
        createdBy: { select: { id: true, name: true, email: true } },
      },
    });

    res.status(201).json(newItem);
  } catch (error: any) {
    console.error('Error adding subtask checklist item:', error);
    res.status(500).json({ error: 'Failed to add checklist item', details: error.message });
  }
};

// ============================================
// GET ALL CHECKLIST ITEMS FOR SUBTASK
// ============================================
export const getChecklistItems = async (req: AuthRequest, res: Response) => {
  try {
    const { subtaskId } = req.params;
    const userId = req.user!.userId;

    // Exclude submittedForReviewAt (stored as string, causes Prisma error)
    const subtask = await prisma.subtask.findUnique({ 
      where: { id: subtaskId },
      select: {
        id: true,
        createdById: true,
        assigneeId: true,
        parentTask: {
          select: {
            id: true,
            creatorId: true,
            assigneeId: true,
          }
        }
      }
    });
    
    if (!subtask) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }

    // Permission check: subtask creator, assignee, parent task creator/assignee, or admin
    const canView = subtask.createdById === userId || 
                    subtask.assigneeId === userId ||
                    subtask.parentTask.creatorId === userId ||
                    subtask.parentTask.assigneeId === userId ||
                    req.user!.role === 'admin';
    
    if (!canView) {
      res.status(403).json({ error: 'You do not have permission to view checklist items for this subtask' });
      return;
    }

    const items = await prisma.subtaskChecklistItem.findMany({
      where: { subtaskId },
      include: {
        assignee: { select: { id: true, name: true, email: true } },
        createdBy: { select: { id: true, name: true, email: true } },
        completedByUser: { select: { id: true, name: true, email: true } },
      },
      orderBy: { orderIndex: 'asc' },
    });

    res.json(items);
  } catch (error: any) {
    console.error('Error fetching subtask checklist items:', error);
    res.status(500).json({ error: 'Failed to fetch checklist items', details: error.message });
  }
};

// ============================================
// UPDATE CHECKLIST ITEM
// ============================================
export const updateChecklistItem = async (req: AuthRequest, res: Response) => {
  try {
    const { subtaskId, itemId } = req.params;
    const { title, description, completed, assigneeId } = req.body;
    const userId = req.user!.userId;

    const item = await prisma.subtaskChecklistItem.findUnique({ 
      where: { id: itemId },
      include: { 
        subtask: { 
          include: { parentTask: true } 
        } 
      }
    });
    
    if (!item || item.subtaskId !== subtaskId) {
      res.status(404).json({ error: 'Checklist item not found' });
      return;
    }

    // Permission check
    const canUpdate = item.createdById === userId || 
                      item.assigneeId === userId || 
                      item.subtask.createdById === userId || 
                      item.subtask.assigneeId === userId ||
                      item.subtask.parentTask.creatorId === userId ||
                      req.user!.role === 'admin';
    
    if (!canUpdate) {
      res.status(403).json({ error: 'You do not have permission to update this checklist item' });
      return;
    }

    const updateData: any = {};
    if (title !== undefined) updateData.title = title.trim();
    if (description !== undefined) updateData.description = description?.trim() || null;
    if (assigneeId !== undefined) updateData.assigneeId = assigneeId;

    if (completed !== undefined) {
      updateData.completed = completed;
      if (completed && !item.completed) {
        updateData.completedAt = new Date();
        updateData.completedBy = userId;
      } else if (!completed && item.completed) {
        updateData.completedAt = null;
        updateData.completedBy = null;
      }
    }

    const updatedItem = await prisma.subtaskChecklistItem.update({
      where: { id: itemId },
      data: updateData,
      include: {
        assignee: { select: { id: true, name: true, email: true } },
        createdBy: { select: { id: true, name: true, email: true } },
        completedByUser: { select: { id: true, name: true, email: true } },
      },
    });

    res.json(updatedItem);
  } catch (error: any) {
    console.error('Error updating subtask checklist item:', error);
    res.status(500).json({ error: 'Failed to update checklist item', details: error.message });
  }
};

// ============================================
// DELETE CHECKLIST ITEM
// ============================================
export const deleteChecklistItem = async (req: AuthRequest, res: Response) => {
  try {
    const { subtaskId, itemId } = req.params;
    const userId = req.user!.userId;

    const item = await prisma.subtaskChecklistItem.findUnique({ 
      where: { id: itemId },
      include: { 
        subtask: { 
          include: { parentTask: true } 
        } 
      }
    });
    
    if (!item || item.subtaskId !== subtaskId) {
      res.status(404).json({ error: 'Checklist item not found' });
      return;
    }

    // Permission check: only creator, subtask creator, or admin
    const canDelete = item.createdById === userId || 
                      item.subtask.createdById === userId || 
                      item.subtask.parentTask.creatorId === userId ||
                      req.user!.role === 'admin';
    
    if (!canDelete) {
      res.status(403).json({ error: 'You do not have permission to delete this checklist item' });
      return;
    }

    await prisma.subtaskChecklistItem.delete({ where: { id: itemId } });
    res.status(204).send();
  } catch (error: any) {
    console.error('Error deleting subtask checklist item:', error);
    res.status(500).json({ error: 'Failed to delete checklist item', details: error.message });
  }
};

// ============================================
// REORDER CHECKLIST ITEMS
// ============================================
export const reorderChecklistItems = async (req: AuthRequest, res: Response) => {
  try {
    const { subtaskId } = req.params;
    const { itemIds } = req.body; // Array of item IDs in new order
    const userId = req.user!.userId;

    if (!Array.isArray(itemIds) || itemIds.length === 0) {
      res.status(400).json({ error: 'itemIds must be a non-empty array' });
      return;
    }

    // Exclude submittedForReviewAt (stored as string, causes Prisma error)
    const subtask = await prisma.subtask.findUnique({ 
      where: { id: subtaskId },
      select: {
        id: true,
        createdById: true,
        assigneeId: true,
        parentTask: {
          select: {
            id: true,
            creatorId: true,
            assigneeId: true,
          }
        }
      }
    });
    
    if (!subtask) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }

    // Permission check
    const canReorder = subtask.createdById === userId || 
                       subtask.assigneeId === userId ||
                       subtask.parentTask.creatorId === userId ||
                       req.user!.role === 'admin';
    
    if (!canReorder) {
      res.status(403).json({ error: 'You do not have permission to reorder checklist items' });
      return;
    }

    // Update order indexes
    await Promise.all(
      itemIds.map((itemId, index) =>
        prisma.subtaskChecklistItem.update({
          where: { id: itemId, subtaskId },
          data: { orderIndex: index }
        })
      )
    );

    // Return updated items
    const items = await prisma.subtaskChecklistItem.findMany({
      where: { subtaskId },
      include: {
        assignee: { select: { id: true, name: true, email: true } },
        createdBy: { select: { id: true, name: true, email: true } },
        completedByUser: { select: { id: true, name: true, email: true } },
      },
      orderBy: { orderIndex: 'asc' },
    });

    res.json(items);
  } catch (error: any) {
    console.error('Error reordering subtask checklist items:', error);
    res.status(500).json({ error: 'Failed to reorder checklist items', details: error.message });
  }
};

// ============================================
// BULK UPDATE CHECKLIST ITEMS
// ============================================
export const bulkUpdateChecklistItems = async (req: AuthRequest, res: Response) => {
  try {
    const { subtaskId } = req.params;
    const { itemIds, description, completed } = req.body;
    const userId = req.user!.userId;

    if (!itemIds || !Array.isArray(itemIds) || itemIds.length === 0) {
      res.status(400).json({ error: 'itemIds array is required and must not be empty' });
      return;
    }

    // Exclude submittedForReviewAt (stored as string, causes Prisma error)
    const subtask = await prisma.subtask.findUnique({ 
      where: { id: subtaskId },
      select: {
        id: true,
        createdById: true,
        assigneeId: true,
        parentTask: {
          select: {
            id: true,
            creatorId: true,
            assigneeId: true,
          }
        }
      }
    });
    
    if (!subtask) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }

    // Fetch all items to verify they exist and user has permission
    const items = await prisma.subtaskChecklistItem.findMany({
      where: {
        id: { in: itemIds },
        subtaskId: subtaskId,
      },
    });

    if (items.length !== itemIds.length) {
      res.status(400).json({ error: 'Some checklist items not found' });
      return;
    }

    // Check permissions for all items
    const canUpdate = items.every(item => {
      return item.createdById === userId || 
             item.assigneeId === userId || 
             subtask.createdById === userId || 
             subtask.assigneeId === userId ||
             subtask.parentTask.creatorId === userId ||
             req.user!.role === 'admin';
    });

    if (!canUpdate) {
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
        prisma.subtaskChecklistItem.update({
          where: { id: itemId },
          data: updateData,
          include: {
            assignee: { select: { id: true, name: true, email: true } },
            createdBy: { select: { id: true, name: true, email: true } },
            completedByUser: { select: { id: true, name: true, email: true } },
          },
        })
      )
    );

    res.json(updatedItems);
  } catch (error: any) {
    console.error('Error bulk updating subtask checklist items:', error);
    res.status(500).json({ error: 'Failed to bulk update checklist items', details: error.message });
  }
};
