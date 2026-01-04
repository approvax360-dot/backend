import prisma from '../database';

/**
 * Check if subtask is blocked by incomplete dependencies
 */
export async function checkIfSubtaskIsBlocked(subtaskId: string): Promise<boolean> {
  const { canStart } = await canSubtaskStart(subtaskId);
  return !canStart;
}

/**
 * Check if subtask can start based on ALL its dependencies
 */
export async function canSubtaskStart(subtaskId: string): Promise<{
  canStart: boolean;
  blockedBy: string[];
  reason: string;
}> {
  const subtask = await prisma.subtask.findUnique({
    where: { id: subtaskId },
    select: { status: true }
  });
  
  if (!subtask) {
    return { canStart: false, blockedBy: [], reason: 'Subtask not found' };
  }
  
  // Get all dependencies
  const dependencies = await prisma.subtaskDependency.findMany({
    where: { subtaskId },
    include: {
      dependsOn: { 
        select: { 
          id: true, 
          title: true, 
          status: true,
          startDate: true,
          completedAt: true
        } 
      }
    }
  });
  
  if (dependencies.length === 0) {
    return { canStart: true, blockedBy: [], reason: 'No dependencies' };
  }
  
  const blockedBy: string[] = [];
  
  for (const dep of dependencies) {
    const predecessor = dep.dependsOn;
    
    if (dep.type === 'finish_to_start') {
      // FS: Predecessor must be completed
      if (predecessor.status !== 'completed') {
        blockedBy.push(`${predecessor.title} (must be completed first)`);
      }
    } else if (dep.type === 'start_to_start') {
      // SS: Predecessor must be started (in_progress or completed)
      if (predecessor.status === 'pending' && !predecessor.startDate) {
        blockedBy.push(`${predecessor.title} (must be started first)`);
      }
    }
  }
  
  if (blockedBy.length > 0) {
    return {
      canStart: false,
      blockedBy,
      reason: `Waiting on ${blockedBy.length} prerequisite(s)`
    };
  }
  
  return { canStart: true, blockedBy: [], reason: 'All dependencies satisfied' };
}

/**
 * Auto-update subtask blocked status based on dependencies
 */
export async function updateSubtaskBlockedStatus(subtaskId: string): Promise<void> {
  const { canStart, blockedBy } = await canSubtaskStart(subtaskId);
  
  const subtask = await prisma.subtask.findUnique({
    where: { id: subtaskId },
    select: { status: true }
  });
  
  if (!subtask) return;
  
  // If can't start and not already completed, mark as blocked
  if (!canStart && subtask.status !== 'completed') {
    await prisma.subtask.update({
      where: { id: subtaskId },
      data: { status: 'blocked' }
    });
  }
  
  // If can start and currently blocked, change to pending
  if (canStart && subtask.status === 'blocked') {
    await prisma.subtask.update({
      where: { id: subtaskId },
      data: { status: 'pending' }
    });
  }
}

/**
 * When a subtask status changes, update all dependent subtasks
 */
export async function onSubtaskStatusChange(
  subtaskId: string, 
  newStatus: string
): Promise<void> {
  // Find all subtasks that depend on this one
  const dependents = await prisma.subtaskDependency.findMany({
    where: { dependsOnId: subtaskId },
    select: { subtaskId: true, type: true }
  });
  
  for (const dep of dependents) {
    // For SS dependencies, unblock when this task starts
    if (dep.type === 'start_to_start' && 
        (newStatus === 'in_progress' || newStatus === 'completed')) {
      await updateSubtaskBlockedStatus(dep.subtaskId);
    }
    
    // For FS dependencies, unblock when this task completes
    if (dep.type === 'finish_to_start' && newStatus === 'completed') {
      await updateSubtaskBlockedStatus(dep.subtaskId);
    }
  }
}

/**
 * Detect circular dependencies using DFS
 */
export async function hasCircularDependency(
  subtaskId: string, 
  dependsOnId: string
): Promise<boolean> {
  const visited = new Set<string>();
  const recursionStack = new Set<string>();
  
  async function detectCycle(currentId: string): Promise<boolean> {
    if (recursionStack.has(currentId)) return true; // Cycle detected
    if (visited.has(currentId)) return false;
    
    visited.add(currentId);
    recursionStack.add(currentId);
    
    // Get all dependencies of current subtask
    const deps = await prisma.subtaskDependency.findMany({
      where: { subtaskId: currentId },
      select: { dependsOnId: true }
    });
    
    for (const dep of deps) {
      if (await detectCycle(dep.dependsOnId)) {
        return true;
      }
    }
    
    recursionStack.delete(currentId);
    return false;
  }
  
  // Check if adding this dependency creates a cycle
  // Temporarily consider the new edge exists
  const wouldCreateCycle = dependsOnId === subtaskId || await detectCycle(dependsOnId);
  
  return wouldCreateCycle;
}

/**
 * Validate dependency types make sense
 */
export function validateDependencyTypes(
  subtaskStatus: string,
  predecessorStatus: string,
  dependencyType: 'finish_to_start' | 'start_to_start'
): { valid: boolean; message?: string } {
  // Start-to-Start: Both should ideally be pending or in_progress
  if (dependencyType === 'start_to_start') {
    if (predecessorStatus === 'completed') {
      return {
        valid: true,
        message: 'Warning: Predecessor already completed. Consider using Finish-to-Start instead.'
      };
    }
  }
  
  // Finish-to-Start: Standard blocking
  if (dependencyType === 'finish_to_start') {
    if (subtaskStatus === 'completed' && predecessorStatus !== 'completed') {
      return {
        valid: false,
        message: 'Cannot add FS dependency: Successor is already completed but predecessor is not.'
      };
    }
  }
  
  return { valid: true };
}

/**
 * Update parent task status based on subtasks
 */
export async function updateParentTaskStatus(parentTaskId: string): Promise<void> {
  const subtasks = await prisma.subtask.findMany({
    where: { parentTaskId },
    select: { status: true, dueDate: true }
  });
  
  if (subtasks.length === 0) return;
  
  const now = new Date();
  const total = subtasks.length;
  const completed = subtasks.filter(s => s.status === 'completed').length;
  const inProgress = subtasks.filter(s => s.status === 'in_progress').length;
  const overdue = subtasks.filter(s => 
    s.dueDate && s.dueDate < now && s.status !== 'completed'
  ).length;
  
  let newStatus: string;
  
  if (overdue > 0) {
    newStatus = 'at_risk';
  } else if (completed === total) {
    newStatus = 'completed';
  } else if (inProgress > 0 || completed > 0) {
    newStatus = 'in_progress';
  } else {
    return; // Keep current status
  }
  
  await prisma.task.update({
    where: { id: parentTaskId },
    data: { status: newStatus }
  });
}

/**
 * Log subtask activity
 */
export async function logSubtaskActivity(
  subtaskId: string,
  userId: string,
  action: string,
  details?: any
): Promise<void> {
  await prisma.subtaskActivity.create({
    data: {
      subtaskId,
      userId,
      action,
      details: details ? JSON.stringify(details) : null
    }
  });
}

/**
 * Permission checks - Get access level for task
 */
export type AccessLevel = 'full' | 'view-only' | 'none';

export async function getTaskAccessLevel(
  userId: string,
  taskId: string
): Promise<AccessLevel> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      creatorId: true,
      assigneeId: true,
      subtasks: {
        where: { assigneeId: userId },
        select: { id: true }
      }
    }
  });
  
  if (!task) return 'none';
  
  // Full access: creator or assignee
  if (task.creatorId === userId || task.assigneeId === userId) {
    return 'full';
  }
  
  // View-only: assigned to any subtask
  if (task.subtasks.length > 0) {
    return 'view-only';
  }
  
  return 'none';
}

