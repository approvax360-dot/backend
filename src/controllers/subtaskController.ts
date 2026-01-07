import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import {
  checkIfSubtaskIsBlocked,
  hasCircularDependency,
  updateParentTaskStatus,
  logSubtaskActivity,
  getTaskAccessLevel,
  canSubtaskStart,
  updateSubtaskBlockedStatus,
  onSubtaskStatusChange,
  validateDependencyTypes
} from '../utils/subtaskHelpers';

// ============================================
// CREATE SUBTASK
// ============================================
export const createSubtask = async (req: AuthRequest, res: Response) => {
  try {
    const { parentTaskId } = req.params;
    const { title, description, assigneeId, startDate, dueDate, estimatedHours, priority } = req.body;
    const userId = req.user!.userId;
    const organizationId = req.user!.organizationId;
    
    // Validation
    if (!title || title.trim() === '') {
      res.status(400).json({ error: 'Title is required' });
      return;
    }
    
    // Check permission (must own parent task or be admin)
    const task = await prisma.task.findUnique({
      where: { id: parentTaskId },
      select: { 
        creatorId: true, 
        assigneeId: true, 
        startDate: true,
        dueDate: true
      }
    });
    
    if (!task) {
      res.status(404).json({ error: 'Parent task not found' });
      return;
    }
    
    const canCreate = task.creatorId === userId || 
                      task.assigneeId === userId || 
                      req.user!.role === 'admin';
    
    if (!canCreate) {
      res.status(403).json({ error: 'Permission denied. Only task creator, assignee, or admin can create subtasks.' });
      return;
    }
    
    // Validate date range
    if (startDate && dueDate && new Date(startDate) > new Date(dueDate)) {
      res.status(400).json({ 
        error: 'Start date cannot be later than due date' 
      });
      return;
    }
    
    // Validate due date (must be <= parent due date)
    if (dueDate && task.dueDate && new Date(dueDate) > task.dueDate) {
      res.status(400).json({ 
        error: 'Subtask due date cannot be later than parent task due date' 
      });
      return;
    }
    
    // Get next order index
    const lastSubtask = await prisma.subtask.findFirst({
      where: { parentTaskId },
      orderBy: { orderIndex: 'desc' }
    });
    
    const orderIndex = (lastSubtask?.orderIndex || 0) + 1;
    
    // Create subtask
    const subtask = await prisma.subtask.create({
      data: {
        parentTaskId,
        title: title.trim(),
        description: description?.trim() || null,
        assigneeId: assigneeId || null,
        startDate: startDate ? new Date(startDate) : null,
        dueDate: dueDate ? new Date(dueDate) : null,
        estimatedHours: estimatedHours || null,
        priority: priority || null,
        orderIndex,
        createdById: userId,
        organizationId
      },
      include: {
        assignee: { select: { id: true, name: true, email: true } },
        createdBy: { select: { id: true, name: true } }
      }
    });
    
    // Log activity
    await logSubtaskActivity(subtask.id, userId, 'created', {
      title: subtask.title
    });
    
    // Update parent status
    await updateParentTaskStatus(parentTaskId);
    
    res.status(201).json(subtask);
  } catch (error) {
    console.error('Error creating subtask:', error);
    res.status(500).json({ error: 'Failed to create subtask' });
  }
};

// ============================================
// GET ALL SUBTASKS FOR A PARENT TASK
// ============================================
export const getSubtasks = async (req: AuthRequest, res: Response) => {
  try {
    const { parentTaskId } = req.params;
    const userId = req.user!.userId;
    const isAdmin = req.user!.role === 'admin';
    
    // Check if user has access to parent task
    const task = await prisma.task.findUnique({
      where: { id: parentTaskId },
      select: {
        id: true,
        creatorId: true,
        assigneeId: true,
        subtasks: {
          where: { assigneeId: userId },
          select: { id: true },
          take: 1
        }
      }
    });
    
    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    
    // Allow access if user is admin, creator, assignee, or has a subtask assigned
    const hasAccess = isAdmin || 
                      task.creatorId === userId || 
                      task.assigneeId === userId || 
                      task.subtasks.length > 0;
    
    if (!hasAccess) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
    
    const subtasks = await prisma.subtask.findMany({
      where: { parentTaskId },
      include: {
        assignee: { select: { id: true, name: true, email: true } },
        createdBy: { select: { id: true, name: true } },
        blockedBy: {
          include: {
            dependsOn: { select: { id: true, title: true, status: true } }
          }
        },
        blocking: {
          include: {
            subtask: { select: { id: true, title: true } }
          }
        },
        _count: {
          select: { comments: true }
        }
      },
      orderBy: { orderIndex: 'asc' }
    });
    
    res.json(subtasks);
  } catch (error) {
    console.error('Error fetching subtasks:', error);
    res.status(500).json({ error: 'Failed to fetch subtasks' });
  }
};

// ============================================
// GET SINGLE SUBTASK DETAIL
// ============================================
export const getSubtask = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;
    
    const subtask = await prisma.subtask.findUnique({
      where: { id },
      include: {
        parentTask: {
          select: {
            id: true,
            title: true,
            description: true,
            status: true,
            dueDate: true,
            creatorId: true,
            assigneeId: true,
            assignee: { select: { id: true, name: true } },
            creator: { select: { id: true, name: true } },
            department: { select: { id: true, name: true } },
            project: { select: { id: true, name: true, color: true } },
            folder: { select: { id: true, name: true, color: true } },
            amount: true
          }
        },
        assignee: { select: { id: true, name: true, email: true } },
        createdBy: { select: { id: true, name: true } },
        blockedBy: {
          include: {
            dependsOn: { 
              select: { 
                id: true, 
                title: true, 
                status: true, 
                assignee: { select: { name: true } } 
              } 
            }
          }
        },
        blocking: {
          include: {
            subtask: { 
              select: { 
                id: true, 
                title: true, 
                assignee: { select: { name: true } } 
              } 
            }
          }
        },
        comments: {
          include: {
            user: { select: { id: true, name: true } }
          },
          orderBy: { createdAt: 'desc' }
        },
        activities: {
          include: {
            user: { select: { id: true, name: true } }
          },
          orderBy: { createdAt: 'desc' },
          take: 20
        }
      }
    });
    
    if (!subtask) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }
    
    // Check permission
    const canView = subtask.assigneeId === userId || 
                    subtask.parentTask.creatorId === userId || 
                    subtask.parentTask.assigneeId === userId || 
                    req.user!.role === 'admin';
    
    if (!canView) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
    
    // Determine access level
    const hasFullAccess = subtask.assigneeId === userId || 
                          subtask.parentTask.creatorId === userId || 
                          subtask.parentTask.assigneeId === userId || 
                          req.user!.role === 'admin';
    
    res.json({
      ...subtask,
      accessLevel: hasFullAccess ? 'full' : 'view-only'
    });
  } catch (error) {
    console.error('Error fetching subtask:', error);
    res.status(500).json({ error: 'Failed to fetch subtask' });
  }
};

// ============================================
// UPDATE SUBTASK
// ============================================
export const updateSubtask = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { title, description, assigneeId, dueDate, status, estimatedHours, priority, startDate } = req.body;
    const userId = req.user!.userId;
    
    const existing = await prisma.subtask.findUnique({
      where: { id },
      include: {
        parentTask: { select: { creatorId: true, assigneeId: true, dueDate: true } }
      }
    });
    
    if (!existing) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }
    
    // Check permission
    const canEdit = existing.assigneeId === userId || 
                    existing.parentTask.creatorId === userId || 
                    existing.parentTask.assigneeId === userId || 
                    req.user!.role === 'admin';
    
    if (!canEdit) {
      res.status(403).json({ error: 'Permission denied' });
      return;
    }
    
    // Validate date range
    const finalStartDate = startDate !== undefined ? (startDate ? new Date(startDate) : null) : existing.startDate;
    const finalDueDate = dueDate !== undefined ? (dueDate ? new Date(dueDate) : null) : existing.dueDate;
    
    if (finalStartDate && finalDueDate && finalStartDate > finalDueDate) {
      res.status(400).json({ 
        error: 'Start date cannot be later than due date' 
      });
      return;
    }
    
    // Validate due date
    if (dueDate && existing.parentTask.dueDate && new Date(dueDate) > existing.parentTask.dueDate) {
      res.status(400).json({ 
        error: 'Subtask due date cannot be later than parent task due date' 
      });
      return;
    }
    
    // If trying to start or mark in-progress, check dependencies
    if (status && (status === 'in_progress' || status === 'completed')) {
      const { canStart, blockedBy, reason } = await canSubtaskStart(id);
      
      if (!canStart && status === 'in_progress') {
        res.status(400).json({ 
          error: 'Cannot start subtask. It is blocked.',
          blockedBy,
          reason
        });
        return;
      }
    }
    
    const updateData: any = {};
    if (title !== undefined) updateData.title = title.trim();
    if (description !== undefined) updateData.description = description?.trim() || null;
    if (assigneeId !== undefined) updateData.assigneeId = assigneeId;
    if (dueDate !== undefined) updateData.dueDate = dueDate ? new Date(dueDate) : null;
    if (estimatedHours !== undefined) updateData.estimatedHours = estimatedHours;
    if (priority !== undefined) updateData.priority = priority;
    
    if (status !== undefined) {
      updateData.status = status;
      
      // Auto-set startDate when marking in_progress
      if (status === 'in_progress' && !existing.startDate) {
        updateData.startDate = new Date();
      }
      
      // Auto-set completedAt when marking completed
      if (status === 'completed') {
        updateData.completedAt = new Date();
      }
    }
    
    if (startDate !== undefined) {
      updateData.startDate = startDate ? new Date(startDate) : null;
    }
    
    const updated = await prisma.subtask.update({
      where: { id },
      data: updateData,
      include: {
        assignee: { select: { id: true, name: true, email: true } }
      }
    });
    
    // Log activity
    if (status && status !== existing.status) {
      await logSubtaskActivity(id, userId, 'status_changed', {
        from: existing.status,
        to: status
      });
      
      // Trigger cascade update for dependent subtasks
      await onSubtaskStatusChange(id, status);
    }
    
    if (assigneeId && assigneeId !== existing.assigneeId) {
      await logSubtaskActivity(id, userId, 'assigned', {
        assigneeId
      });
    }
    
    if (title && title !== existing.title) {
      await logSubtaskActivity(id, userId, 'title_changed', {
        from: existing.title,
        to: title
      });
    }
    
    // Update parent status
    await updateParentTaskStatus(existing.parentTaskId);
    
    res.json(updated);
  } catch (error) {
    console.error('Error updating subtask:', error);
    res.status(500).json({ error: 'Failed to update subtask' });
  }
};

// ============================================
// DELETE SUBTASK
// ============================================
export const deleteSubtask = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;
    
    const subtask = await prisma.subtask.findUnique({
      where: { id },
      include: {
        parentTask: { select: { creatorId: true, assigneeId: true } },
        blocking: true
      }
    });
    
    if (!subtask) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }
    
    // Check permission
    const canDelete = subtask.parentTask.creatorId === userId || 
                      req.user!.role === 'admin';
    
    if (!canDelete) {
      res.status(403).json({ error: 'Permission denied. Only task creator or admin can delete subtasks.' });
      return;
    }
    
    // Check if other subtasks depend on this
    if (subtask.blocking.length > 0) {
      res.status(400).json({ 
        error: 'Cannot delete subtask that other subtasks depend on. Remove dependencies first.' 
      });
      return;
    }
    
    await prisma.subtask.delete({ where: { id } });
    
    // Update parent status
    await updateParentTaskStatus(subtask.parentTaskId);
    
    res.json({ message: 'Subtask deleted successfully' });
  } catch (error) {
    console.error('Error deleting subtask:', error);
    res.status(500).json({ error: 'Failed to delete subtask' });
  }
};

// ============================================
// ADD DEPENDENCY
// ============================================
export const addDependency = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params; // subtask that will be blocked
    const { dependsOnId, type = 'finish_to_start' } = req.body;
    const userId = req.user!.userId;
    
    if (!dependsOnId) {
      res.status(400).json({ error: 'dependsOnId is required' });
      return;
    }
    
    // Validate both subtasks exist and are in same parent
    const [subtask, dependsOn] = await Promise.all([
      prisma.subtask.findUnique({ 
        where: { id }, 
        select: { 
          parentTaskId: true, 
          status: true,
          title: true 
        } 
      }),
      prisma.subtask.findUnique({ 
        where: { id: dependsOnId }, 
        select: { 
          parentTaskId: true, 
          status: true,
          title: true 
        } 
      })
    ]);
    
    if (!subtask || !dependsOn) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }
    
    if (subtask.parentTaskId !== dependsOn.parentTaskId) {
      res.status(400).json({ 
        error: 'Dependencies must be within the same parent task' 
      });
      return;
    }
    
    // Check for circular dependency
    const hasCircular = await hasCircularDependency(id, dependsOnId);
    if (hasCircular) {
      res.status(400).json({ 
        error: 'Circular dependency detected. This would create an infinite loop.' 
      });
      return;
    }
    
    // Validate dependency type makes sense
    const validation = validateDependencyTypes(
      subtask.status,
      dependsOn.status,
      type
    );
    
    if (!validation.valid) {
      res.status(400).json({ error: validation.message });
      return;
    }
    
    // Create dependency
    const dependency = await prisma.subtaskDependency.create({
      data: { 
        subtaskId: id, 
        dependsOnId,
        type,
        createdById: userId
      },
      include: {
        dependsOn: {
          select: {
            id: true,
            title: true,
            status: true
          }
        }
      }
    });
    
    // Update blocked status
    await updateSubtaskBlockedStatus(id);
    
    // Log activity
    await logSubtaskActivity(id, userId, 'dependency_added', {
      dependsOnId,
      dependsOnTitle: dependsOn.title,
      type
    });
    
    // Warning message if applicable
    const response: any = { dependency };
    if (validation.message) {
      response.warning = validation.message;
    }
    
    res.json(response);
  } catch (error: any) {
    if (error.code === 'P2002') {
      res.status(400).json({ error: 'This dependency already exists' });
      return;
    }
    console.error('Error adding dependency:', error);
    res.status(500).json({ error: 'Failed to add dependency' });
  }
};

// ============================================
// REMOVE DEPENDENCY
// ============================================
export const removeDependency = async (req: AuthRequest, res: Response) => {
  try {
    const { id, dependencyId } = req.params;
    const userId = req.user!.userId;
    
    const dependency = await prisma.subtaskDependency.findUnique({
      where: { id: dependencyId },
      select: { subtaskId: true, dependsOnId: true }
    });
    
    if (!dependency) {
      res.status(404).json({ error: 'Dependency not found' });
      return;
    }
    
    if (dependency.subtaskId !== id) {
      res.status(400).json({ error: 'Dependency does not belong to this subtask' });
      return;
    }
    
    await prisma.subtaskDependency.delete({
      where: { id: dependencyId }
    });
    
    // Check if subtask is still blocked
    const isStillBlocked = await checkIfSubtaskIsBlocked(id);
    if (!isStillBlocked) {
      const subtask = await prisma.subtask.findUnique({
        where: { id },
        select: { status: true }
      });
      
      if (subtask && subtask.status === 'blocked') {
        await prisma.subtask.update({
          where: { id },
          data: { status: 'pending' }
        });
      }
    }
    
    await logSubtaskActivity(id, userId, 'dependency_removed', { dependencyId });
    
    res.json({ message: 'Dependency removed' });
  } catch (error) {
    console.error('Error removing dependency:', error);
    res.status(500).json({ error: 'Failed to remove dependency' });
  }
};

// ============================================
// ADD COMMENT
// ============================================
export const addComment = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { content } = req.body;
    const userId = req.user!.userId;
    
    if (!content || content.trim() === '') {
      res.status(400).json({ error: 'Comment content is required' });
      return;
    }
    
    const subtask = await prisma.subtask.findUnique({
      where: { id },
      include: {
        parentTask: { select: { creatorId: true, assigneeId: true } }
      }
    });
    
    if (!subtask) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }
    
    // Check permission
    const canComment = subtask.assigneeId === userId || 
                       subtask.parentTask.creatorId === userId || 
                       subtask.parentTask.assigneeId === userId || 
                       req.user!.role === 'admin';
    
    if (!canComment) {
      res.status(403).json({ error: 'Permission denied' });
      return;
    }
    
    const comment = await prisma.subtaskComment.create({
      data: {
        subtaskId: id,
        userId,
        content: content.trim()
      },
      include: {
        user: { select: { id: true, name: true } }
      }
    });
    
    await logSubtaskActivity(id, userId, 'comment_added', {
      commentId: comment.id
    });
    
    res.status(201).json(comment);
  } catch (error) {
    console.error('Error adding comment:', error);
    res.status(500).json({ error: 'Failed to add comment' });
  }
};

// ============================================
// GET USER'S ASSIGNED SUBTASKS
// ============================================
export const getMySubtasks = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const organizationId = req.user!.organizationId;
    const { status, overdue } = req.query;
    
    const where: any = { 
      assigneeId: userId,
      organizationId 
    };
    
    if (status) {
      where.status = status;
    }
    
    if (overdue === 'true') {
      where.dueDate = { lt: new Date() };
      where.status = { not: 'completed' };
    }
    
    const subtasks = await prisma.subtask.findMany({
      where,
      include: {
        parentTask: {
          select: {
            id: true,
            title: true,
            status: true,
            assignee: { select: { id: true, name: true } },
            creator: { select: { id: true, name: true } }
          }
        },
        blockedBy: {
          include: {
            dependsOn: { select: { title: true, status: true } }
          }
        },
        _count: {
          select: { comments: true }
        }
      },
      orderBy: { dueDate: 'asc' }
    });
    
    res.json(subtasks);
  } catch (error) {
    console.error('Error fetching user subtasks:', error);
    res.status(500).json({ error: 'Failed to fetch subtasks' });
  }
};

// ============================================
// REORDER SUBTASKS
// ============================================
export const reorderSubtasks = async (req: AuthRequest, res: Response) => {
  try {
    const { parentTaskId } = req.params;
    const { subtaskOrders } = req.body; // Array of { id, orderIndex }
    const userId = req.user!.userId;
    
    if (!Array.isArray(subtaskOrders)) {
      res.status(400).json({ error: 'subtaskOrders must be an array' });
      return;
    }
    
    // Check permission
    const task = await prisma.task.findUnique({
      where: { id: parentTaskId },
      select: { creatorId: true, assigneeId: true }
    });
    
    if (!task) {
      res.status(404).json({ error: 'Parent task not found' });
      return;
    }
    
    const canReorder = task.creatorId === userId || 
                       task.assigneeId === userId || 
                       req.user!.role === 'admin';
    
    if (!canReorder) {
      res.status(403).json({ error: 'Permission denied' });
      return;
    }
    
    // Update order indices
    await Promise.all(
      subtaskOrders.map(({ id, orderIndex }) =>
        prisma.subtask.update({
          where: { id },
          data: { orderIndex }
        })
      )
    );
    
    res.json({ message: 'Subtasks reordered successfully' });
  } catch (error) {
    console.error('Error reordering subtasks:', error);
    res.status(500).json({ error: 'Failed to reorder subtasks' });
  }
};

