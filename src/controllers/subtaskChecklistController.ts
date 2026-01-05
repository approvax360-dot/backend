/**
 * Subtask Checklist Controller
 * 
 * Handles CRUD operations for subtask checklist items
 */

import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { logSubtaskActivity, getTaskAccessLevel } from '../utils/subtaskHelpers';

// ============================================
// CREATE CHECKLIST ITEM
// ============================================
export const createChecklistItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { subtaskId } = req.params;
    const { title, description, assigneeId } = req.body;
    const userId = req.user!.userId;
    
    // Validation
    if (!title || title.trim() === '') {
      res.status(400).json({ error: 'Title is required' });
      return;
    }
    
    // Check if subtask exists and user has access
    const subtask = await prisma.subtask.findUnique({
      where: { id: subtaskId },
      include: {
        parentTask: {
          select: { creatorId: true, assigneeId: true }
        }
      }
    });
    
    if (!subtask) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }
    
    // Check permissions
    const accessLevel = await getTaskAccessLevel(userId, subtask.parentTaskId);
    if (accessLevel === 'none') {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
    
    // Get highest order index
    const lastItem = await prisma.subtaskChecklistItem.findFirst({
      where: { subtaskId },
      orderBy: { orderIndex: 'desc' }
    });
    
    const orderIndex = lastItem ? lastItem.orderIndex + 1 : 0;
    
    // Create checklist item
    const checklistItem = await prisma.subtaskChecklistItem.create({
      data: {
        subtaskId,
        title: title.trim(),
        description: description?.trim() || null,
        assigneeId: assigneeId || null,
        createdById: userId,
        orderIndex
      },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        completedByUser: { select: { id: true, name: true, email: true } }
      }
    });
    
    // Log activity
    await logSubtaskActivity(
      subtaskId,
      userId,
      'checklist_item_added',
      { title: checklistItem.title }
    );
    
    res.status(201).json(checklistItem);
  } catch (error: any) {
    console.error('Create checklist item error:', error);
    res.status(500).json({ error: 'Failed to create checklist item' });
  }
};

// ============================================
// GET CHECKLIST ITEMS
// ============================================
export const getChecklistItems = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { subtaskId } = req.params;
    const userId = req.user!.userId;
    
    // Check if subtask exists
    const subtask = await prisma.subtask.findUnique({
      where: { id: subtaskId },
      select: { parentTaskId: true }
    });
    
    if (!subtask) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }
    
    // Check permissions
    const accessLevel = await getTaskAccessLevel(userId, subtask.parentTaskId);
    if (accessLevel === 'none') {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
    
    // Get checklist items
    const items = await prisma.subtaskChecklistItem.findMany({
      where: { subtaskId },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        completedByUser: { select: { id: true, name: true, email: true } }
      },
      orderBy: { orderIndex: 'asc' }
    });
    
    res.json(items);
  } catch (error: any) {
    console.error('Get checklist items error:', error);
    res.status(500).json({ error: 'Failed to get checklist items' });
  }
};

// ============================================
// UPDATE CHECKLIST ITEM
// ============================================
export const updateChecklistItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { subtaskId, itemId } = req.params;
    const { title, description, assigneeId, completed } = req.body;
    const userId = req.user!.userId;
    
    // Check if item exists
    const item = await prisma.subtaskChecklistItem.findUnique({
      where: { id: itemId },
      include: {
        subtask: {
          select: { parentTaskId: true }
        }
      }
    });
    
    if (!item || item.subtaskId !== subtaskId) {
      res.status(404).json({ error: 'Checklist item not found' });
      return;
    }
    
    // Check permissions
    const accessLevel = await getTaskAccessLevel(userId, item.subtask.parentTaskId);
    if (accessLevel === 'none') {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
    
    // Build update data
    const updateData: any = {};
    
    if (title !== undefined) {
      if (title.trim() === '') {
        res.status(400).json({ error: 'Title cannot be empty' });
        return;
      }
      updateData.title = title.trim();
    }
    
    if (description !== undefined) {
      updateData.description = description?.trim() || null;
    }
    
    if (assigneeId !== undefined) {
      updateData.assigneeId = assigneeId || null;
    }
    
    // Handle completion
    if (completed !== undefined) {
      updateData.completed = completed;
      if (completed && !item.completed) {
        // Marking as completed
        updateData.completedAt = new Date();
        updateData.completedBy = userId;
      } else if (!completed && item.completed) {
        // Marking as incomplete
        updateData.completedAt = null;
        updateData.completedBy = null;
      }
    }
    
    // Update item
    const updatedItem = await prisma.subtaskChecklistItem.update({
      where: { id: itemId },
      data: updateData,
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        completedByUser: { select: { id: true, name: true, email: true } }
      }
    });
    
    // Log activity if completion status changed
    if (completed !== undefined && completed !== item.completed) {
      await logSubtaskActivity(
        subtaskId,
        userId,
        completed ? 'checklist_item_completed' : 'checklist_item_reopened',
        { title: updatedItem.title }
      );
    }
    
    res.json(updatedItem);
  } catch (error: any) {
    console.error('Update checklist item error:', error);
    res.status(500).json({ error: 'Failed to update checklist item' });
  }
};

// ============================================
// DELETE CHECKLIST ITEM
// ============================================
export const deleteChecklistItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { subtaskId, itemId } = req.params;
    const userId = req.user!.userId;
    const isAdmin = req.user!.role === 'admin';
    
    // Check if item exists
    const item = await prisma.subtaskChecklistItem.findUnique({
      where: { id: itemId },
      include: {
        subtask: {
          include: {
            parentTask: {
              select: { creatorId: true }
            }
          }
        }
      }
    });
    
    if (!item || item.subtaskId !== subtaskId) {
      res.status(404).json({ error: 'Checklist item not found' });
      return;
    }
    
    // Only creator of checklist item, task creator, or admin can delete
    const canDelete = 
      item.createdById === userId ||
      item.subtask.parentTask.creatorId === userId ||
      item.subtask.createdById === userId ||
      isAdmin;
    
    if (!canDelete) {
      res.status(403).json({ error: 'Only the creator or admin can delete this item' });
      return;
    }
    
    // Delete item
    await prisma.subtaskChecklistItem.delete({
      where: { id: itemId }
    });
    
    // Log activity
    await logSubtaskActivity(
      subtaskId,
      userId,
      'checklist_item_deleted',
      { title: item.title }
    );
    
    res.json({ message: 'Checklist item deleted successfully' });
  } catch (error: any) {
    console.error('Delete checklist item error:', error);
    res.status(500).json({ error: 'Failed to delete checklist item' });
  }
};

// ============================================
// REORDER CHECKLIST ITEMS
// ============================================
export const reorderChecklistItems = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { subtaskId } = req.params;
    const { itemIds } = req.body; // Array of item IDs in new order
    const userId = req.user!.userId;
    
    if (!Array.isArray(itemIds) || itemIds.length === 0) {
      res.status(400).json({ error: 'itemIds must be a non-empty array' });
      return;
    }
    
    // Check if subtask exists
    const subtask = await prisma.subtask.findUnique({
      where: { id: subtaskId },
      select: { parentTaskId: true }
    });
    
    if (!subtask) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }
    
    // Check permissions
    const accessLevel = await getTaskAccessLevel(userId, subtask.parentTaskId);
    if (accessLevel === 'none') {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
    
    // Update order indices
    await Promise.all(
      itemIds.map((itemId, index) =>
        prisma.subtaskChecklistItem.updateMany({
          where: { 
            id: itemId,
            subtaskId // Ensure item belongs to this subtask
          },
          data: { orderIndex: index }
        })
      )
    );
    
    // Get updated items
    const items = await prisma.subtaskChecklistItem.findMany({
      where: { subtaskId },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        completedByUser: { select: { id: true, name: true, email: true } }
      },
      orderBy: { orderIndex: 'asc' }
    });
    
    res.json(items);
  } catch (error: any) {
    console.error('Reorder checklist items error:', error);
    res.status(500).json({ error: 'Failed to reorder checklist items' });
  }
};

