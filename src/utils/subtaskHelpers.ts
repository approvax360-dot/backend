import prisma from '../database';

// Simple in-memory cache for dependency checks (TTL: 30 seconds)
// This helps reduce database queries for frequently accessed subtasks
const dependencyCache = new Map<string, { result: any; timestamp: number }>();
const CACHE_TTL = 30000; // 30 seconds

function getCached(key: string): any | null {
  const cached = dependencyCache.get(key);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.result;
  }
  dependencyCache.delete(key);
  return null;
}

function setCache(key: string, result: any): void {
  dependencyCache.set(key, { result, timestamp: Date.now() });
  
  // Clean up old cache entries periodically (keep cache size manageable)
  if (dependencyCache.size > 1000) {
    const now = Date.now();
    for (const [k, v] of dependencyCache.entries()) {
      if (now - v.timestamp > CACHE_TTL) {
        dependencyCache.delete(k);
      }
    }
  }
}

function clearCacheForSubtask(subtaskId: string): void {
  // Clear cache entries related to this subtask
  for (const key of dependencyCache.keys()) {
    if (key.includes(subtaskId)) {
      dependencyCache.delete(key);
    }
  }
}

/**
 * Check if subtask is blocked by incomplete dependencies
 */
export async function checkIfSubtaskIsBlocked(subtaskId: string): Promise<boolean> {
  const { canStart } = await canSubtaskStart(subtaskId);
  return !canStart;
}

/**
 * Check if subtask can start based on ALL its dependencies
 * Enhanced with support for all dependency types (FS, SS, FF, SF)
 */
export async function canSubtaskStart(subtaskId: string, useCache: boolean = true): Promise<{
  canStart: boolean;
  blockedBy: string[];
  reason: string;
  blockingDetails?: Array<{ subtaskId: string; title: string; dependencyType: string; requirement: string }>;
}> {
  // Check cache first (performance optimization)
  const cacheKey = `canStart:${subtaskId}`;
  if (useCache) {
    const cached = getCached(cacheKey);
    if (cached !== null) {
      return cached;
    }
  }
  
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
  const blockingDetails: Array<{ subtaskId: string; title: string; dependencyType: string; requirement: string }> = [];
  
  for (const dep of dependencies) {
    const predecessor = dep.dependsOn;
    const isStarted = predecessor.status === 'in_progress' || 
                     predecessor.status === 'completed' ||
                     (predecessor.startDate !== null);
    const isCompleted = predecessor.status === 'completed';
    
    if (dep.type === 'finish_to_start') {
      // FS: Predecessor must be completed
      if (!isCompleted) {
        const reason = predecessor.status === 'blocked' 
          ? `${predecessor.title} (must be completed first, but is blocked by dependencies)`
          : `${predecessor.title} (must be completed first)`;
        blockedBy.push(reason);
        blockingDetails.push({
          subtaskId: predecessor.id,
          title: predecessor.title,
          dependencyType: 'Finish-to-Start',
          requirement: 'Predecessor must be completed'
        });
      }
    } else if (dep.type === 'start_to_start') {
      // SS: Predecessor must be started (in_progress or completed) OR must have a startDate set
      if (!isStarted) {
        const reason = predecessor.status === 'blocked'
          ? `${predecessor.title} (must be started first, but is blocked by dependencies)`
          : `${predecessor.title} (must be started first)`;
        blockedBy.push(reason);
        blockingDetails.push({
          subtaskId: predecessor.id,
          title: predecessor.title,
          dependencyType: 'Start-to-Start',
          requirement: 'Predecessor must be started (in progress or completed)'
        });
      }
      // Additional check: if predecessor is blocked, this is also blocked
      if (predecessor.status === 'blocked') {
        blockedBy.push(`${predecessor.title} (is blocked by dependencies)`);
      }
    } else if (dep.type === 'finish_to_finish') {
      // FF: Predecessor must be completed (successor can start, but must finish after predecessor)
      // For starting, FF behaves like FS - predecessor must be completed
      if (!isCompleted) {
        const reason = predecessor.status === 'blocked'
          ? `${predecessor.title} (must be completed first for Finish-to-Finish dependency, but is blocked)`
          : `${predecessor.title} (must be completed first for Finish-to-Finish dependency)`;
        blockedBy.push(reason);
        blockingDetails.push({
          subtaskId: predecessor.id,
          title: predecessor.title,
          dependencyType: 'Finish-to-Finish',
          requirement: 'Predecessor must be completed (successor finishes after predecessor)'
        });
      }
    } else if (dep.type === 'start_to_finish') {
      // SF: Predecessor must be started (successor finishes when predecessor starts)
      if (!isStarted) {
        const reason = predecessor.status === 'blocked'
          ? `${predecessor.title} (must be started first for Start-to-Finish dependency, but is blocked)`
          : `${predecessor.title} (must be started first for Start-to-Finish dependency)`;
        blockedBy.push(reason);
        blockingDetails.push({
          subtaskId: predecessor.id,
          title: predecessor.title,
          dependencyType: 'Start-to-Finish',
          requirement: 'Predecessor must be started (successor finishes when predecessor starts)'
        });
      }
    }
  }
  
  const result = blockedBy.length > 0
    ? {
        canStart: false,
        blockedBy,
        reason: `Waiting on ${blockedBy.length} prerequisite(s)`,
        blockingDetails
      }
    : { canStart: true, blockedBy: [], reason: 'All dependencies satisfied' };
  
  // Cache the result
  if (useCache) {
    setCache(cacheKey, result);
  }
  
  return result;
}

/**
 * Auto-update subtask blocked status based on dependencies
 * Performance optimized: Only updates if status actually needs to change
 */
export async function updateSubtaskBlockedStatus(subtaskId: string): Promise<void> {
  const { canStart } = await canSubtaskStart(subtaskId);
  
  const subtask = await prisma.subtask.findUnique({
    where: { id: subtaskId },
    select: { status: true }
  });
  
  if (!subtask) return;
  
  // Only update if status needs to change (performance optimization)
  if (!canStart && subtask.status !== 'completed' && subtask.status !== 'blocked') {
    // Need to block
    await prisma.subtask.update({
      where: { id: subtaskId },
      data: { status: 'blocked' }
    });
    // Clear cache since status changed
    clearCacheForSubtask(subtaskId);
  } else if (canStart && subtask.status === 'blocked') {
    // Need to unblock
    await prisma.subtask.update({
      where: { id: subtaskId },
      data: { status: 'pending' }
    });
    // Clear cache since status changed
    clearCacheForSubtask(subtaskId);
  }
  // If status is already correct, skip update (performance optimization)
}

/**
 * Batch update blocked statuses for multiple subtasks
 * Performance optimization: Reduces database queries
 */
export async function batchUpdateBlockedStatuses(subtaskIds: string[]): Promise<void> {
  if (subtaskIds.length === 0) return;
  
  // Process in parallel but limit concurrency to avoid overwhelming the database
  const BATCH_SIZE = 10;
  for (let i = 0; i < subtaskIds.length; i += BATCH_SIZE) {
    const batch = subtaskIds.slice(i, i + BATCH_SIZE);
    await Promise.all(batch.map(id => updateSubtaskBlockedStatus(id)));
  }
}

/**
 * When a subtask status changes, update all dependent subtasks
 * Enhanced to support all dependency types (FS, SS, FF, SF)
 * Uses transaction for atomic updates
 */
export async function onSubtaskStatusChange(
  subtaskId: string, 
  newStatus: string
): Promise<void> {
  // Use transaction to ensure atomicity
  await prisma.$transaction(async (tx) => {
    // Find all subtasks that depend on this one
    const dependents = await tx.subtaskDependency.findMany({
      where: { dependsOnId: subtaskId },
      select: { subtaskId: true, type: true }
    });
    
    const updatePromises: Promise<void>[] = [];
    
    for (const dep of dependents) {
      let shouldUpdate = false;
      
      if (dep.type === 'finish_to_start') {
        // FS: Unblock when this task completes
        shouldUpdate = newStatus === 'completed';
      } else if (dep.type === 'start_to_start') {
        // SS: Unblock when this task starts (in_progress or completed)
        shouldUpdate = newStatus === 'in_progress' || newStatus === 'completed';
      } else if (dep.type === 'finish_to_finish') {
        // FF: Unblock when this task completes (successor can finish after predecessor)
        shouldUpdate = newStatus === 'completed';
      } else if (dep.type === 'start_to_finish') {
        // SF: Unblock when this task starts (successor finishes when predecessor starts)
        shouldUpdate = newStatus === 'in_progress' || newStatus === 'completed';
      }
      
      if (shouldUpdate) {
        // Update blocked status within transaction
        updatePromises.push(
          updateSubtaskBlockedStatusInTransaction(tx, dep.subtaskId)
        );
      }
    }
    
    await Promise.all(updatePromises);
  });
}

/**
 * Update subtask blocked status within a transaction
 */
async function updateSubtaskBlockedStatusInTransaction(
  tx: any,
  subtaskId: string
): Promise<void> {
  const { canStart } = await canSubtaskStart(subtaskId);
  
  const subtask = await tx.subtask.findUnique({
    where: { id: subtaskId },
    select: { status: true }
  });
  
  if (!subtask) return;
  
  // If can't start and not already completed, mark as blocked
  if (!canStart && subtask.status !== 'completed') {
    await tx.subtask.update({
      where: { id: subtaskId },
      data: { status: 'blocked' }
    });
  }
  
  // If can start and currently blocked, change to pending
  if (canStart && subtask.status === 'blocked') {
    await tx.subtask.update({
      where: { id: subtaskId },
      data: { status: 'pending' }
    });
  }
}

/**
 * Update subtask status with cascading updates wrapped in transaction
 * This ensures all dependent subtasks are updated atomically
 */
export async function updateSubtaskStatusWithCascade(
  subtaskId: string,
  newStatus: string,
  userId: string,
  updateData?: any
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // 1. Update subtask status
    await tx.subtask.update({
      where: { id: subtaskId },
      data: {
        status: newStatus,
        ...updateData
      }
    });
    
    // Clear cache for this subtask
    clearCacheForSubtask(subtaskId);
    
    // 2. Find all subtasks that depend on this one
    const dependents = await tx.subtaskDependency.findMany({
      where: { dependsOnId: subtaskId },
      select: { subtaskId: true, type: true }
    });
    
    // 3. Batch update blocked statuses for dependents (performance optimization)
    const updatePromises: Promise<void>[] = [];
    
    for (const dep of dependents) {
      let shouldUpdate = false;
      
      if (dep.type === 'finish_to_start') {
        shouldUpdate = newStatus === 'completed';
      } else if (dep.type === 'start_to_start') {
        shouldUpdate = newStatus === 'in_progress' || newStatus === 'completed';
      } else if (dep.type === 'finish_to_finish') {
        shouldUpdate = newStatus === 'completed';
      } else if (dep.type === 'start_to_finish') {
        shouldUpdate = newStatus === 'in_progress' || newStatus === 'completed';
      }
      
      if (shouldUpdate) {
        updatePromises.push(
          updateSubtaskBlockedStatusInTransaction(tx, dep.subtaskId)
        );
      }
    }
    
    // Use batch processing for better performance
    await Promise.all(updatePromises);
    
    // 4. Update parent task status
    const subtask = await tx.subtask.findUnique({
      where: { id: subtaskId },
      select: { parentTaskId: true }
    });
    
    if (subtask) {
      await updateParentTaskStatusInTransaction(tx, subtask.parentTaskId);
    }
  });
}

/**
 * Update parent task status within a transaction
 */
async function updateParentTaskStatusInTransaction(
  tx: any,
  parentTaskId: string
): Promise<void> {
  const subtasks = await tx.subtask.findMany({
    where: { parentTaskId },
    select: { status: true, dueDate: true }
  });
  
  if (subtasks.length === 0) return;
  
  // Fetch parent task to check approval requirements
  const parentTask = await tx.task.findUnique({
    where: { id: parentTaskId },
    select: { 
      status: true,
      approvalType: true
    }
  });
  
  if (!parentTask) return;
  
  // If task is already pending approval, don't change status
  // Wait for approvals to complete
  if (parentTask.status === 'pending_approval') {
    return;
  }
  
  const now = new Date();
  const total = subtasks.length;
  const completed = subtasks.filter((s: { status: string; dueDate: Date | null }) => s.status === 'completed').length;
  const inProgress = subtasks.filter((s: { status: string; dueDate: Date | null }) => s.status === 'in_progress').length;
  const overdue = subtasks.filter((s: { status: string; dueDate: Date | null }) => 
    s.dueDate && s.dueDate < now && s.status !== 'completed'
  ).length;
  
  let newStatus: string;
  
  if (overdue > 0) {
    newStatus = 'at_risk';
  } else if (completed === total) {
    // Check if task requires approval
    if (parentTask.approvalType && parentTask.approvalType !== 'none') {
      // Task has approval workflow - set to pending_approval
      // Note: The actual approval process (generating approvers) should be triggered
      // when the task is manually completed by the assignee
      newStatus = 'pending_approval';
    } else {
      // No approval required - can mark as completed
      newStatus = 'completed';
    }
  } else if (inProgress > 0 || completed > 0) {
    newStatus = 'in_progress';
  } else {
    return; // Keep current status
  }
  
  await tx.task.update({
    where: { id: parentTaskId },
    data: { status: newStatus }
  });
}

/**
 * Detect circular dependencies using DFS
 * Enhanced version that checks if adding a dependency would create a cycle
 */
export async function hasCircularDependency(
  subtaskId: string, 
  dependsOnId: string
): Promise<boolean> {
  // Self-dependency is always a cycle
  if (dependsOnId === subtaskId) {
    return true;
  }
  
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
  const wouldCreateCycle = await detectCycle(dependsOnId);
  
  return wouldCreateCycle;
}

/**
 * Detect ALL circular dependencies in the entire dependency graph for a parent task
 * Returns detailed information about cycles found
 */
export async function detectAllCycles(parentTaskId: string): Promise<{
  hasCycle: boolean;
  cycles: string[][]; // Array of cycles found (each cycle is an array of subtask IDs)
  affectedSubtasks: string[];
}> {
  // Get all subtasks and dependencies for this parent task
  const subtasks = await prisma.subtask.findMany({
    where: { parentTaskId },
    select: { id: true }
  });
  
  const dependencies = await prisma.subtaskDependency.findMany({
    where: {
      subtask: { parentTaskId }
    },
    select: {
      subtaskId: true,
      dependsOnId: true
    }
  });
  
  // Build adjacency list
  const graph = new Map<string, string[]>();
  subtasks.forEach(s => graph.set(s.id, []));
  dependencies.forEach(d => {
    if (!graph.has(d.subtaskId)) graph.set(d.subtaskId, []);
    graph.get(d.subtaskId)!.push(d.dependsOnId);
  });
  
  // Detect cycles using DFS
  const cycles: string[][] = [];
  const visited = new Set<string>();
  const recursionStack = new Set<string>();
  const path: string[] = [];
  
  function findCycles(node: string): void {
    if (recursionStack.has(node)) {
      // Cycle detected - extract the cycle from the path
      const cycleStart = path.indexOf(node);
      if (cycleStart !== -1) {
        cycles.push([...path.slice(cycleStart), node]);
      }
      return;
    }
    
    if (visited.has(node)) return;
    
    visited.add(node);
    recursionStack.add(node);
    path.push(node);
    
    const neighbors = graph.get(node) || [];
    for (const neighbor of neighbors) {
      findCycles(neighbor);
    }
    
    recursionStack.delete(node);
    path.pop();
  }
  
  // Check each subtask for cycles
  for (const subtaskId of graph.keys()) {
    if (!visited.has(subtaskId)) {
      findCycles(subtaskId);
    }
  }
  
  // Remove duplicate cycles (same cycle found from different starting points)
  const uniqueCycles = cycles.map(cycle => {
    // Normalize cycle by starting from the smallest ID (lexicographically)
    const minId = cycle.reduce((min, id) => id < min ? id : min, cycle[0]);
    const minIndex = cycle.indexOf(minId);
    return cycle.slice(minIndex).concat(cycle.slice(0, minIndex));
  });
  
  const seen = new Set<string>();
  const deduplicatedCycles: string[][] = [];
  for (const cycle of uniqueCycles) {
    const key = cycle.join('->');
    if (!seen.has(key)) {
      seen.add(key);
      deduplicatedCycles.push(cycle);
    }
  }
  
  return {
    hasCycle: deduplicatedCycles.length > 0,
    cycles: deduplicatedCycles,
    affectedSubtasks: Array.from(new Set(deduplicatedCycles.flat()))
  };
}

/**
 * Validate dependency types make sense
 * Enhanced to support all dependency types (FS, SS, FF, SF)
 */
export function validateDependencyTypes(
  subtaskStatus: string,
  predecessorStatus: string,
  dependencyType: 'finish_to_start' | 'start_to_start' | 'finish_to_finish' | 'start_to_finish'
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
  
  // Finish-to-Finish: Predecessor should ideally not be completed yet
  if (dependencyType === 'finish_to_finish') {
    if (predecessorStatus === 'completed' && subtaskStatus === 'completed') {
      return {
        valid: true,
        message: 'Warning: Both tasks already completed. This dependency may not be necessary.'
      };
    }
    if (subtaskStatus === 'completed' && predecessorStatus !== 'completed') {
      return {
        valid: false,
        message: 'Cannot add FF dependency: Successor is already completed but predecessor is not.'
      };
    }
  }
  
  // Start-to-Finish: Rare dependency type
  if (dependencyType === 'start_to_finish') {
    if (predecessorStatus === 'completed' && subtaskStatus !== 'completed') {
      return {
        valid: true,
        message: 'Warning: Predecessor already started/completed. Successor should finish when predecessor starts.'
      };
    }
    if (subtaskStatus === 'completed' && predecessorStatus === 'pending') {
      return {
        valid: false,
        message: 'Cannot add SF dependency: Successor is already completed but predecessor has not started.'
      };
    }
  }
  
  return { valid: true };
}

/**
 * Calculate critical path for a parent task
 * Returns the longest dependency chain and estimated duration
 */
export async function calculateCriticalPath(parentTaskId: string): Promise<{
  criticalPath: Array<{ subtaskId: string; title: string; estimatedDays: number }>;
  totalDuration: number;
  pathDetails: string;
}> {
  // Get all subtasks with dependencies
  const subtasks = await prisma.subtask.findMany({
    where: { parentTaskId },
    select: {
      id: true,
      title: true,
      estimatedHours: true,
      status: true
    }
  });
  
  const dependencies = await prisma.subtaskDependency.findMany({
    where: {
      subtask: { parentTaskId }
    },
    select: {
      subtaskId: true,
      dependsOnId: true,
      type: true
    }
  });
  
  // Build graph (only FS dependencies count for critical path)
  // Graph direction: dependsOnId -> subtaskId (predecessor points to successor)
  const graph = new Map<string, string[]>();
  const estimatedDays = new Map<string, number>();
  
  subtasks.forEach(s => {
    graph.set(s.id, []);
    estimatedDays.set(s.id, (s.estimatedHours || 0) / 8); // Convert hours to days
  });
  
  // Only FS dependencies affect critical path
  // For critical path, we need: predecessor -> successor
  // So: dependsOnId (predecessor) -> subtaskId (successor)
  dependencies
    .filter(d => d.type === 'finish_to_start')
    .forEach(d => {
      if (!graph.has(d.dependsOnId)) graph.set(d.dependsOnId, []);
      graph.get(d.dependsOnId)!.push(d.subtaskId);
    });
  
  // Find all paths using DFS and calculate longest
  let maxPath: string[] = [];
  let maxDuration = 0;
  
  function findLongestPath(node: string, path: string[], duration: number, visited: Set<string>): void {
    if (visited.has(node)) return; // Avoid cycles
    
    visited.add(node);
    path.push(node);
    duration += estimatedDays.get(node) || 0;
    
    // Check if this is a longer path
    if (duration > maxDuration) {
      maxDuration = duration;
      maxPath = [...path];
    }
    
    // Continue to dependents
    const neighbors = graph.get(node) || [];
    for (const neighbor of neighbors) {
      findLongestPath(neighbor, path, duration, visited);
    }
    
    visited.delete(node);
    path.pop();
  }
  
  // Start from all nodes with no incoming edges (potential start nodes)
  // A node has incoming edges if it's a successor (subtaskId) in any FS dependency
  const hasIncoming = new Set(
    dependencies
      .filter(d => d.type === 'finish_to_start') // Only FS dependencies create incoming edges
      .map(d => d.subtaskId) // Successor has incoming edge from predecessor
  );
  const startNodes = subtasks.filter(s => !hasIncoming.has(s.id)).map(s => s.id);
  
  if (startNodes.length === 0) {
    // If all nodes have dependencies, start from any node
    if (subtasks.length > 0) {
      startNodes.push(subtasks[0].id);
    }
  }
  
  for (const startNode of startNodes) {
    if (startNode) {
      findLongestPath(startNode, [], 0, new Set());
    }
  }
  
  // Build critical path details
  const criticalPath = maxPath.map(id => {
    const subtask = subtasks.find(s => s.id === id);
    return {
      subtaskId: id,
      title: subtask?.title || 'Unknown',
      estimatedDays: estimatedDays.get(id) || 0
    };
  });
  
  const pathDetails = criticalPath.length > 0
    ? criticalPath.map((s, i) => `${i + 1}. ${s.title} (${s.estimatedDays.toFixed(1)}d)`).join(' → ')
    : 'No critical path found (no dependencies or all subtasks independent)';
  
  return {
    criticalPath,
    totalDuration: maxDuration,
    pathDetails
  };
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
  
  // Fetch parent task to check approval requirements
  const parentTask = await prisma.task.findUnique({
    where: { id: parentTaskId },
    select: { 
      status: true,
      approvalType: true
    }
  });
  
  if (!parentTask) return;
  
  // If task is already pending approval, don't change status
  // Wait for approvals to complete
  if (parentTask.status === 'pending_approval') {
    return;
  }
  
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
    // Check if task requires approval
    if (parentTask.approvalType && parentTask.approvalType !== 'none') {
      // Task has approval workflow - set to pending_approval
      // Note: The actual approval process (generating approvers) should be triggered
      // when the task is manually completed by the assignee
      newStatus = 'pending_approval';
    } else {
      // No approval required - can mark as completed
      newStatus = 'completed';
    }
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

