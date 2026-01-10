import prisma from '../database';
import { detectAllCycles } from '../utils/subtaskHelpers';

/**
 * Deadlock Detection Service
 * Periodically checks for circular dependencies (deadlocks) in subtask dependency graphs
 * 
 * Run this as a background job (e.g., every 5-10 minutes)
 */

export interface DeadlockReport {
  taskId: string;
  taskTitle: string;
  hasDeadlock: boolean;
  cycles: string[][];
  affectedSubtasks: string[];
  detectedAt: Date;
}

/**
 * Detect deadlocks for a specific parent task
 */
export async function detectDeadlockForTask(parentTaskId: string): Promise<DeadlockReport | null> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: parentTaskId },
      select: { id: true, title: true }
    });
    
    if (!task) return null;
    
    const { hasCycle, cycles, affectedSubtasks } = await detectAllCycles(parentTaskId);
    
    if (!hasCycle) return null;
    
    return {
      taskId: task.id,
      taskTitle: task.title,
      hasDeadlock: true,
      cycles,
      affectedSubtasks,
      detectedAt: new Date()
    };
  } catch (error) {
    console.error(`[Deadlock Detection] Error checking task ${parentTaskId}:`, error);
    return null;
  }
}

/**
 * Detect deadlocks for all tasks with subtasks
 * Returns array of deadlock reports
 */
export async function detectAllDeadlocks(): Promise<DeadlockReport[]> {
  try {
    // Get all parent tasks that have subtasks
    const parentTasks = await prisma.task.findMany({
      where: {
        subtasks: { some: {} }
      },
      select: { id: true, title: true }
    });
    
    const reports: DeadlockReport[] = [];
    
    // Check each task for deadlocks
    for (const parent of parentTasks) {
      const report = await detectDeadlockForTask(parent.id);
      if (report) {
        reports.push(report);
      }
    }
    
    return reports;
  } catch (error) {
    console.error('[Deadlock Detection] Error detecting deadlocks:', error);
    return [];
  }
}

/**
 * Mark deadlocked subtasks and log the issue
 */
export async function markDeadlockedSubtasks(
  taskId: string,
  affectedSubtaskIds: string[]
): Promise<void> {
  try {
    // Update subtasks to blocked status (they're already blocked, but ensure it)
    await prisma.subtask.updateMany({
      where: {
        id: { in: affectedSubtaskIds },
        status: { not: 'completed' }
      },
      data: {
        status: 'blocked'
      }
    });
    
    // Log deadlock detection in task activity
    await prisma.taskActivity.create({
      data: {
        taskId,
        userId: 'system', // System-generated activity
        action: 'deadlock_detected',
        fieldName: 'dependencies',
        oldValue: null,
        newValue: JSON.stringify({ affectedSubtasks: affectedSubtaskIds }),
        description: `System detected circular dependencies (deadlock) affecting ${affectedSubtaskIds.length} subtask(s). These subtasks are blocked until dependencies are resolved.`
      }
    });
    
    console.warn(`[Deadlock Detection] Marked ${affectedSubtaskIds.length} subtasks as blocked due to deadlock in task ${taskId}`);
  } catch (error) {
    console.error('[Deadlock Detection] Error marking deadlocked subtasks:', error);
  }
}

/**
 * Main function to run periodic deadlock detection
 * Call this from a cron job or scheduled task
 */
export async function runDeadlockDetection(): Promise<{
  totalTasksChecked: number;
  deadlocksFound: number;
  reports: DeadlockReport[];
}> {
  console.log('[Deadlock Detection] Starting periodic deadlock detection...');
  
  const reports = await detectAllDeadlocks();
  
  // Mark deadlocked subtasks
  for (const report of reports) {
    await markDeadlockedSubtasks(report.taskId, report.affectedSubtasks);
  }
  
  const result = {
    totalTasksChecked: reports.length > 0 ? reports.length : 0,
    deadlocksFound: reports.length,
    reports
  };
  
  if (reports.length > 0) {
    console.warn(`[Deadlock Detection] Found ${reports.length} deadlock(s):`, reports);
  } else {
    console.log('[Deadlock Detection] No deadlocks detected.');
  }
  
  return result;
}



