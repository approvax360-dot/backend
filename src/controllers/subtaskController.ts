import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import {
  checkIfSubtaskIsBlocked,
  hasCircularDependency,
  detectAllCycles,
  updateParentTaskStatus,
  logSubtaskActivity,
  getTaskAccessLevel,
  canSubtaskStart,
  updateSubtaskBlockedStatus,
  onSubtaskStatusChange,
  updateSubtaskStatusWithCascade,
  validateDependencyTypes,
  calculateCriticalPath
} from '../utils/subtaskHelpers';
import { calculateDueDateWithWorkingDays } from '../utils/workingDaysCalculator';
import { buildAuthorizedContext } from '../middleware/authorizedContext';
import { authorize } from '../access/authorizationService';
import { authorizeSubtask, authorizeTask } from '../access/taskAccess';

// Helper: parse a date string (YYYY-MM-DD or ISO) into UTC midnight to avoid timezone shift
function parseToUTCDate(value: any): Date | null {
  if (!value) return null;
  if (typeof value === 'string') {
    if (!value.includes('T')) {
      // Date-only string "YYYY-MM-DD" → UTC midnight
      const [year, month, day] = value.split('-').map(Number);
      if (year && month && day) {
        return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
      }
    } else {
      // ISO string with time — extract date part to avoid timezone conversion
      const datePart = value.split('T')[0];
      const [year, month, day] = datePart.split('-').map(Number);
      if (year && month && day) {
        return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
      }
    }
  }
  try {
    const d = new Date(value);
    if (isNaN(d.getTime())) return null;
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0));
  } catch {
    return null;
  }
}

const sameUtcDate = (a?: Date | null, b?: Date | null): boolean => {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.toISOString().split('T')[0] === b.toISOString().split('T')[0];
};

/**
 * Detect a subtask's actual start moment from its activity log.
 * Mirrors the frontend logic exactly so persisted forecast dates and the UI agree.
 *
 * If no evidence exists, returns null. We deliberately do NOT fall back to the
 * baseline start — "started date unknown" is a valid state and must not be
 * silently rewritten to baseline (which would mask real slippage).
 */
const detectActualStartFromActivities = (
  activities: Array<{ action?: string | null; createdAt?: Date | string | null; details?: any }> | undefined,
  status?: string | null,
  _baselineStart?: Date | null
): Date | null => {
  const tryParseDetails = (raw: any): Record<string, any> | null => {
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    if (typeof raw !== 'string') return null;
    let parsed: any = raw;
    for (let i = 0; i < 2; i++) {
      if (typeof parsed !== 'string') break;
      try { parsed = JSON.parse(parsed); } catch { break; }
    }
    return parsed && typeof parsed === 'object' ? parsed : null;
  };

  const isStart = (a: any): boolean => {
    const action = String(a?.action || '').toLowerCase();
    if (action !== 'status_changed' && action !== 'started' && action !== 'start') return false;
    const details = tryParseDetails(a?.details);
    const to = typeof details?.to === 'string' ? details.to.toLowerCase() : '';
    const statusKey = typeof details?.status === 'string' ? details.status.toLowerCase() : '';
    const description = typeof details?.description === 'string' ? details.description.toLowerCase() : '';
    return (
      to === 'in_progress' ||
      statusKey === 'in_progress' ||
      description.includes('in progress') ||
      action === 'started' ||
      action === 'start'
    );
  };

  const explicit = (activities || []).find(isStart);
  const explicitDate = explicit?.createdAt ? new Date(explicit.createdAt as any) : null;
  if (explicitDate && !isNaN(explicitDate.getTime())) return explicitDate;

  // Best-effort: most-recent generic status_changed when status is in_progress / completed,
  // for legacy data with non-standard activity payloads. Still no baseline fallback.
  if (status === 'in_progress' || status === 'completed') {
    const fallback = (activities || []).find((a) => String(a?.action || '').toLowerCase() === 'status_changed');
    if (fallback?.createdAt) {
      const dt = new Date(fallback.createdAt as any);
      if (!isNaN(dt.getTime())) return dt;
    }
  }
  return null;
};

/**
 * Compute a single subtask's forecast (start + due) from its current state.
 *
 * Semantics (industry standard, MS Project / Primavera P6):
 *   1. If completed → forecast collapses to actual.
 *   2. If actually started → forecastStart = actualStart, forecastDue = actualStart + duration.
 *   3. If a predecessor anchor (FS/SS) drives the start → forecastStart = anchor, forecastDue = anchor + duration.
 *   4. Otherwise → forecast = baseline.
 *
 * Manual schedule overrides (scheduleMode === 'manual') are respected if present
 * on the subtask document. In manual mode the function returns null which signals
 * the caller to leave existing forecast columns alone.
 *
 * Returns null when nothing should be written (e.g. manual mode, missing data).
 */
async function computeForecastForSubtask(
  subtaskId: string,
  organizationId: string | null,
): Promise<{ forecastStartDate: Date | null; forecastDueDate: Date | null } | null> {
  const subtask = await prisma.subtask.findUnique({
    where: { id: subtaskId },
    select: {
      id: true,
      status: true,
      startDate: true,
      dueDate: true,
      baselineStartDate: true,
      baselineDueDate: true,
      forecastStartDate: true,
      forecastDueDate: true,
      estimatedHours: true,
      completedAt: true,
      // scheduleMode is read via raw MongoDB to avoid schema dependency at this point.
      activities: {
        where: { action: 'status_changed' },
        select: { id: true, action: true, createdAt: true, details: true },
        orderBy: { createdAt: 'asc' },
        take: 10,
      },
      blockedBy: {
        include: {
          dependsOn: {
            select: {
              id: true,
              status: true,
              startDate: true,
              dueDate: true,
              baselineStartDate: true,
              baselineDueDate: true,
              forecastStartDate: true,
              forecastDueDate: true,
              completedAt: true,
              estimatedHours: true,
              activities: {
                where: { action: 'status_changed' },
                select: { id: true, action: true, createdAt: true, details: true },
                orderBy: { createdAt: 'asc' },
                take: 10,
              },
            },
          },
        },
      },
    },
  });

  if (!subtask) return null;

  // Read scheduleMode via raw MongoDB (the column may not exist yet on legacy rows).
  let scheduleMode = 'auto';
  try {
    const raw: any = await prisma.$runCommandRaw({
      find: 'subtasks',
      filter: { _id: subtaskId },
      projection: { scheduleMode: 1 },
    });
    const doc = raw?.cursor?.firstBatch?.[0];
    if (doc?.scheduleMode) scheduleMode = String(doc.scheduleMode);
  } catch { /* ignore */ }

  if (scheduleMode === 'manual') return null;

  const baselineStart = subtask.baselineStartDate
    ? new Date(subtask.baselineStartDate)
    : (subtask.startDate ? new Date(subtask.startDate) : null);
  const baselineDue = subtask.baselineDueDate
    ? new Date(subtask.baselineDueDate)
    : (subtask.dueDate ? new Date(subtask.dueDate) : null);
  const requiredDays = Math.max(1, Math.round(((subtask.estimatedHours ?? 8) as number) / 8));
  const actualStart = detectActualStartFromActivities(subtask.activities, subtask.status, baselineStart);
  const actualEnd = subtask.completedAt ? new Date(subtask.completedAt) : null;

  // 1. Completed
  if (actualEnd) {
    return {
      forecastStartDate: actualStart ?? baselineStart ?? null,
      forecastDueDate: actualEnd,
    };
  }

  // 2/3. Determine forecast start: prefer actual start, else strongest dependency anchor, else baseline.
  let forecastStart: Date | null = null;
  if (actualStart) {
    forecastStart = actualStart;
  } else {
    const anchorPromises = (subtask.blockedBy || []).map(async (link: any) => {
      const predecessor = link.dependsOn;
      if (!predecessor) return null;
      const pBaselineStart = predecessor.baselineStartDate
        ? new Date(predecessor.baselineStartDate)
        : (predecessor.startDate ? new Date(predecessor.startDate) : null);
      const pBaselineDue = predecessor.baselineDueDate
        ? new Date(predecessor.baselineDueDate)
        : (predecessor.dueDate ? new Date(predecessor.dueDate) : null);
      const pForecastStart = predecessor.forecastStartDate ? new Date(predecessor.forecastStartDate) : pBaselineStart;
      const pForecastDue = predecessor.forecastDueDate ? new Date(predecessor.forecastDueDate) : pBaselineDue;
      const pActualEnd = predecessor.completedAt ? new Date(predecessor.completedAt) : null;
      const pRequiredDays = Math.max(1, Math.round(((predecessor.estimatedHours ?? 8) as number) / 8));
      const pActualStart = detectActualStartFromActivities(predecessor.activities, predecessor.status, pBaselineStart);

      if (link.type === 'start_to_start') {
        return pActualStart ?? pForecastStart ?? pBaselineStart ?? null;
      }
      // finish_to_start (default — also covers FF/SF here as best-effort FS anchor)
      if (pActualEnd) return pActualEnd;
      if (pActualStart) {
        try {
          return organizationId
            ? await calculateDueDateWithWorkingDays(pActualStart, pRequiredDays, organizationId)
            : null;
        } catch {
          return pForecastDue ?? pBaselineDue ?? null;
        }
      }
      return pForecastDue ?? pBaselineDue ?? null;
    });

    const anchors = (await Promise.all(anchorPromises)).filter(
      (d): d is Date => d instanceof Date && !Number.isNaN(d.getTime()),
    );
    if (anchors.length > 0) {
      forecastStart = anchors.reduce((latest, current) => (current > latest ? current : latest), anchors[0]);
    } else {
      forecastStart = baselineStart;
    }
  }

  if (!forecastStart) {
    return { forecastStartDate: baselineStart, forecastDueDate: baselineDue };
  }

  let forecastDue: Date | null;
  try {
    forecastDue = organizationId
      ? await calculateDueDateWithWorkingDays(forecastStart, requiredDays, organizationId)
      : null;
  } catch {
    forecastDue = null;
  }
  if (!forecastDue) forecastDue = baselineDue;

  return {
    forecastStartDate: parseToUTCDate(forecastStart),
    forecastDueDate: forecastDue ? parseToUTCDate(forecastDue) : null,
  };
}

/**
 * Active forecast propagation:
 *   1. Recompute the changed subtask's OWN forecast (so its own forecast row in DB
 *      reflects the latest actual/baseline state — this is what other endpoints
 *      that don't go through buildPlanningMetricsMap will read).
 *   2. Walk dependents in BFS order, recomputing each one's forecast from its
 *      predecessors' freshly computed forecast.
 *   3. Stop walking a branch when the dependent's forecast didn't change.
 *
 * Baseline columns are NEVER touched here.
 */
const propagateDependentForecastDates = async (
  changedSubtaskId: string,
  organizationId?: string | null,
): Promise<void> => {
  if (!organizationId) return;

  const queue: string[] = [changedSubtaskId];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const currentId = queue.shift() as string;
    if (visited.has(currentId)) continue;
    visited.add(currentId);

    // Recompute current subtask's own forecast.
    const computed = await computeForecastForSubtask(currentId, organizationId);
    let writtenForecastChanged = false;
    if (computed) {
      const existing = await prisma.subtask.findUnique({
        where: { id: currentId },
        select: { forecastStartDate: true, forecastDueDate: true },
      });
      const prevStart = existing?.forecastStartDate ? new Date(existing.forecastStartDate) : null;
      const prevDue = existing?.forecastDueDate ? new Date(existing.forecastDueDate) : null;
      const hasDelta = !sameUtcDate(prevStart, computed.forecastStartDate) || !sameUtcDate(prevDue, computed.forecastDueDate);
      if (hasDelta) {
        await prisma.subtask.update({
          where: { id: currentId },
          data: {
            forecastStartDate: computed.forecastStartDate,
            forecastDueDate: computed.forecastDueDate,
          },
        });
        writtenForecastChanged = true;
      }
    }

    // Always walk dependents on the FIRST hop (the originally-changed subtask),
    // because the trigger event might not have changed THIS subtask's forecast
    // (e.g. an upstream baseline edit). On subsequent hops, prune branches that
    // didn't move so we don't recompute the entire downstream subgraph.
    const isOrigin = currentId === changedSubtaskId;
    if (!isOrigin && !writtenForecastChanged) continue;

    const directDependents = await prisma.subtaskDependency.findMany({
      where: { dependsOnId: currentId },
      select: { subtaskId: true },
    });
    for (const d of directDependents) {
      if (!visited.has(d.subtaskId)) queue.push(d.subtaskId);
    }
  }
};

// ============================================
// CREATE SUBTASK
// ============================================
export const createSubtask = async (req: AuthRequest, res: Response) => {
  try {
    const { parentTaskId } = req.params;
    const {
      title,
      description,
      assigneeId,
      startDate,
      dueDate,
      estimatedHours,
      priority,
      dependsOnId,
      dependencyType = 'finish_to_start',
      requiredDays
    } = req.body;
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
        id: true,
        organizationId: true,
        departmentId: true,
        creatorId: true, 
        assigneeId: true, 
        startDate: true,
        dueDate: true,
        creator: { select: { organizationId: true } },
      }
    });
    
    if (!task) {
      res.status(404).json({ error: 'Parent task not found' });
      return;
    }
    
    const createDecision = await authorize({
      subject: buildAuthorizedContext(req),
      resourceType: 'subtask',
      action: 'create',
      context: {
        resourceId: parentTaskId,
        organizationId: task.organizationId ?? task.creator.organizationId ?? null,
        departmentId: task.departmentId,
        parentCreatorId: task.creatorId,
        parentAssigneeId: task.assigneeId,
      },
      audit: true,
    });
    if (!createDecision.allowed) {
      res.status(403).json({ error: createDecision.reason });
      return;
    }
    
    // Validate date range / dependency-derived dates
    let parsedStartDate = parseToUTCDate(startDate);
    let parsedDueDate = parseToUTCDate(dueDate);

    // Dependency-first scheduling mode
    if (dependsOnId) {
      const required = Number(requiredDays);
      if (!required || required <= 0) {
        res.status(400).json({ error: 'requiredDays must be greater than 0 when dependsOnId is provided' });
        return;
      }

      const predecessor = await prisma.subtask.findUnique({
        where: { id: String(dependsOnId) },
        select: {
          id: true,
          title: true,
          parentTaskId: true,
          startDate: true,
          dueDate: true,
          baselineStartDate: true,
          baselineDueDate: true,
          forecastStartDate: true,
          forecastDueDate: true
        }
      });

      if (!predecessor) {
        res.status(404).json({ error: 'Dependency subtask not found' });
        return;
      }

      if (predecessor.parentTaskId !== parentTaskId) {
        res.status(400).json({ error: 'Dependency subtask must belong to the same parent task' });
        return;
      }

      const depType = String(dependencyType) as 'finish_to_start' | 'start_to_start';
      if (depType !== 'finish_to_start' && depType !== 'start_to_start') {
        res.status(400).json({ error: 'Invalid dependencyType. Use finish_to_start or start_to_start' });
        return;
      }
      const predecessorStartAnchor = predecessor.forecastStartDate || predecessor.baselineStartDate || predecessor.startDate;
      const predecessorFinishAnchor = predecessor.forecastDueDate || predecessor.baselineDueDate || predecessor.dueDate;
      const autoStart = depType === 'start_to_start' ? predecessorStartAnchor : predecessorFinishAnchor;
      if (!autoStart) {
        res.status(400).json({
          error:
            depType === 'start_to_start'
              ? `Selected dependency "${predecessor.title}" has no start date`
              : `Selected dependency "${predecessor.title}" has no due date`
        });
        return;
      }

      parsedStartDate = new Date(autoStart);
      parsedDueDate = await calculateDueDateWithWorkingDays(parsedStartDate, required, organizationId || null);
    }

    if (parsedStartDate && parsedDueDate && parsedStartDate > parsedDueDate) {
      res.status(400).json({ 
        error: 'Start date cannot be later than due date' 
      });
      return;
    }
    
    // Validate due date (must be <= parent due date)
    if (task.dueDate && parsedDueDate && parsedDueDate > task.dueDate) {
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
    
    // Create subtask (+ optional dependency) atomically
    const subtask = await prisma.$transaction(async (tx) => {
      const created = await tx.subtask.create({
        data: {
          parentTaskId,
          title: title.trim(),
          description: description?.trim() || null,
          assigneeId: assigneeId || null,
          startDate: parsedStartDate,
          dueDate: parsedDueDate,
          baselineStartDate: parsedStartDate,
          baselineDueDate: parsedDueDate,
          forecastStartDate: parsedStartDate,
          forecastDueDate: parsedDueDate,
          estimatedHours: estimatedHours || (requiredDays ? Number(requiredDays) * 8 : null),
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

      if (dependsOnId) {
        await tx.subtaskDependency.create({
          data: {
            subtaskId: created.id,
            dependsOnId: String(dependsOnId),
            type: (String(dependencyType || 'finish_to_start') as any),
            createdById: userId
          }
        });
      }

      return created;
    });
    
    // Log activity
    await logSubtaskActivity(subtask.id, userId, 'created', {
      title: subtask.title,
      dependencyCreated: !!dependsOnId,
      dependencyType: dependsOnId ? dependencyType : undefined,
      dependsOnId: dependsOnId || undefined,
      requiredDays: requiredDays || undefined
    });

    if (dependsOnId) {
      await updateSubtaskBlockedStatus(subtask.id);
    }
    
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
    const accessDecision = await authorizeTask(
      buildAuthorizedContext(req),
      parentTaskId,
      'view',
    );
    if (accessDecision.reason === 'Task not found') {
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    if (!accessDecision.allowed) {
      res.status(403).json({ error: accessDecision.reason });
      return;
    }
    
    // Fetch subtasks but exclude submittedForReviewAt (stored as string in MongoDB, causes Prisma error)
    const subtasks = await prisma.subtask.findMany({
      where: { parentTaskId },
      select: {
        id: true,
        parentTaskId: true,
        title: true,
        description: true,
        status: true,
        priority: true,
        assigneeId: true,
        createdById: true,
        startDate: true,
        dueDate: true,
        baselineStartDate: true,
        baselineDueDate: true,
        forecastStartDate: true,
        forecastDueDate: true,
        completedAt: true,
        estimatedHours: true,
        actualHours: true,
        orderIndex: true,
        createdAt: true,
        updatedAt: true,
        assignee: { select: { id: true, name: true, email: true } },
        createdBy: { select: { id: true, name: true } },
        activities: {
          where: { action: 'status_changed' },
          select: { id: true, action: true, createdAt: true, details: true },
          orderBy: { createdAt: 'asc' },
          take: 10
        },
        blockedBy: {
          include: {
            dependsOn: {
              select: {
                id: true,
                title: true,
                status: true,
                startDate: true,
                dueDate: true,
                baselineStartDate: true,
                baselineDueDate: true,
                forecastStartDate: true,
                forecastDueDate: true,
                completedAt: true,
                estimatedHours: true,
                activities: {
                  where: { action: 'status_changed' },
                  select: { id: true, action: true, createdAt: true, details: true },
                  orderBy: { createdAt: 'asc' },
                  take: 10
                }
              }
            }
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
    
    // Fetch review fields for all subtasks via raw MongoDB (workaround for Prisma 6.19.2 bug)
    // Also fetch submittedForReviewAt which is stored as string in MongoDB
    let reviewMap = new Map<string, any>();
    try {
      const reviewData: any = await prisma.$runCommandRaw({
        find: 'subtasks',
        filter: { parentTaskId: parentTaskId },
        projection: { _id: 1, reviewStatus: 1, reviewedBy: 1, reviewedAt: 1, reviewComments: 1, revisionCount: 1, submittedForReviewAt: 1 }
      });

      (reviewData.cursor?.firstBatch || []).forEach((r: any) => {
        reviewMap.set(r._id, r);
      });
    } catch (mongoError: any) {
      console.error('[getSubtasks] Error fetching review fields via MongoDB:', mongoError);
      console.error('[getSubtasks] MongoDB error details:', mongoError.message, mongoError.stack);
      // Continue without review fields if MongoDB query fails
    }

    // Merge review data with subtasks
    const subtasksWithReview = subtasks.map((s: any) => {
      const review = reviewMap.get(s.id) || {};
      // Convert submittedForReviewAt to ISO string (may be string, ISODate, or Extended JSON)
      let submittedForReviewAt = null;
      if (review.submittedForReviewAt) {
        try {
          const val = review.submittedForReviewAt;
          if (typeof val === 'string') {
            submittedForReviewAt = new Date(val).toISOString();
          } else if (val.$date) {
            submittedForReviewAt = typeof val.$date === 'string'
              ? new Date(val.$date).toISOString()
              : new Date(parseInt(val.$date.$numberLong)).toISOString();
          } else if (val instanceof Date) {
            submittedForReviewAt = val.toISOString();
          }
        } catch (e) {
          console.warn(`[getSubtasks] Failed to parse submittedForReviewAt for subtask ${s.id}:`, e);
        }
      }
      return {
        ...s,
        reviewStatus: review.reviewStatus || 'not_submitted',
        reviewedBy: review.reviewedBy || null,
        reviewedAt: review.reviewedAt || null,
        reviewComments: review.reviewComments || null,
        revisionCount: review.revisionCount || 0,
        submittedForReviewAt: submittedForReviewAt,
      };
    });
    
    res.json(subtasksWithReview);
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
    
    // Exclude submittedForReviewAt (stored as string, causes Prisma error)
    const subtask = await prisma.subtask.findUnique({
      where: { id },
      select: {
        id: true,
        parentTaskId: true,
        title: true,
        description: true,
        status: true,
        priority: true,
        assigneeId: true,
        createdById: true,
        startDate: true,
        dueDate: true,
        baselineStartDate: true,
        baselineDueDate: true,
        forecastStartDate: true,
        forecastDueDate: true,
        estimatedHours: true,
        actualHours: true,
        orderIndex: true,
        createdAt: true,
        updatedAt: true,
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
            amount: true,
            approvalType: true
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
                startDate: true,
                dueDate: true,
                baselineStartDate: true,
                baselineDueDate: true,
                forecastStartDate: true,
                forecastDueDate: true,
                completedAt: true,
                estimatedHours: true,
                assignee: { select: { name: true } },
                activities: {
                  where: { action: 'status_changed' },
                  select: { id: true, action: true, createdAt: true, details: true },
                  orderBy: { createdAt: 'asc' },
                  take: 10
                }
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
    
    const viewDecision = await authorizeSubtask(
      buildAuthorizedContext(req),
      id,
      'view',
    );
    if (!viewDecision.allowed) {
      res.status(403).json({ error: viewDecision.reason });
      return;
    }
    
    // Fetch review fields using raw MongoDB (workaround for Prisma bug)
    const reviewData: any = await prisma.$runCommandRaw({
      find: 'subtasks',
      filter: { _id: id },
      projection: { 
        reviewStatus: 1, 
        reviewedBy: 1, 
        reviewedAt: 1, 
        reviewComments: 1,
        revisionCount: 1,
        submittedForReviewAt: 1,
        reviewHistory: 1
      }
    });
    
    const reviewFields = reviewData.cursor?.firstBatch?.[0] || {};
    
    // Resolve reviewedByUser from raw MongoDB (workaround for Prisma 6.19.2 bug)
    let reviewedByUser = null;
    if (reviewFields.reviewedBy) {
      const userResult: any = await prisma.$runCommandRaw({
        find: 'users',
        filter: { _id: reviewFields.reviewedBy },
        projection: { _id: 1, name: 1, email: 1 }
      });
      const userData = userResult.cursor?.firstBatch?.[0];
      if (userData) {
        reviewedByUser = { id: userData._id, name: userData.name, email: userData.email };
      }
    }
    
    // Determine access level
    const hasFullAccess = subtask.assigneeId === userId || 
                          subtask.parentTask.creatorId === userId || 
                          subtask.parentTask.assigneeId === userId || 
                          req.user!.role === 'admin';
    
    // Helper to convert MongoDB date fields to ISO string
    const parseMongoDate = (val: any): string | null => {
      if (!val) return null;
      try {
        if (typeof val === 'string') return new Date(val).toISOString();
        if (val.$date) {
          return typeof val.$date === 'string'
            ? new Date(val.$date).toISOString()
            : new Date(parseInt(val.$date.$numberLong)).toISOString();
        }
        if (val instanceof Date) return val.toISOString();
      } catch (e) {
        return null;
      }
      return null;
    };

    const submittedForReviewAt = parseMongoDate(reviewFields.submittedForReviewAt);
    const reviewedAt = parseMongoDate(reviewFields.reviewedAt);
    
    // Merge regular fields with review fields
    res.json({
      ...subtask,
      reviewStatus: reviewFields.reviewStatus || 'not_submitted',
      reviewedBy: reviewFields.reviewedBy,
      reviewedByUser,
      reviewedAt,
      reviewComments: reviewFields.reviewComments,
      revisionCount: reviewFields.revisionCount || 0,
      submittedForReviewAt: submittedForReviewAt,
      reviewHistory: reviewFields.reviewHistory || [],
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
    
    // Exclude reviewedAt and submittedForReviewAt (stored as strings, causes Prisma error)
    const existing = await prisma.subtask.findUnique({
      where: { id },
      select: {
        id: true,
        title: true,
        assigneeId: true,
        status: true,
        startDate: true,
        dueDate: true,
        baselineStartDate: true,
        baselineDueDate: true,
        forecastStartDate: true,
        forecastDueDate: true,
        estimatedHours: true,
        parentTaskId: true,
        parentTask: { select: { creatorId: true, assigneeId: true, dueDate: true } }
      }
    });
    
    if (!existing) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }
    
    const editDecision = await authorizeSubtask(
      buildAuthorizedContext(req),
      id,
      'edit',
      true,
    );
    if (!editDecision.allowed) {
      res.status(403).json({ error: editDecision.reason });
      return;
    }

    // Completion must be done by assignee (or admin), not by every manager.
    if (status === 'completed' && existing.assigneeId !== userId && req.user!.role !== 'admin') {
      res.status(403).json({
        error: 'Only the subtask assignee or admin can complete this subtask'
      });
      return;
    }
    
    // Validate date range
    const finalStartDate = startDate !== undefined
      ? (startDate ? parseToUTCDate(startDate) : null)
      : (existing.baselineStartDate || existing.startDate);
    const finalDueDate = dueDate !== undefined
      ? (dueDate ? parseToUTCDate(dueDate) : null)
      : (existing.baselineDueDate || existing.dueDate);
    
    if (finalStartDate && finalDueDate && finalStartDate > finalDueDate) {
      res.status(400).json({ 
        error: 'Start date cannot be later than due date' 
      });
      return;
    }
    
    // Validate due date
    if (dueDate && existing.parentTask.dueDate && parseToUTCDate(dueDate) && parseToUTCDate(dueDate)! > existing.parentTask.dueDate) {
      res.status(400).json({ 
        error: 'Subtask due date cannot be later than parent task due date' 
      });
      return;
    }
    
    // If trying to start or complete, check dependencies
    if (status && (status === 'in_progress' || status === 'completed')) {
      const { canStart, blockedBy, reason } = await canSubtaskStart(id);

      if (!canStart) {
        res.status(400).json({
          error: status === 'completed'
            ? 'Cannot complete subtask. It is blocked.'
            : 'Cannot start subtask. It is blocked.',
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
    // BASELINE INTEGRITY:
    // A user editing startDate / dueDate via the form is committing a NEW
    // baseline (the agreed plan). We update the baseline columns and the
    // legacy startDate/dueDate (kept for backwards compatibility and reporting),
    // but we DO NOT touch forecastStartDate / forecastDueDate here.
    // Forecast is recomputed from baseline + actuals + dependencies by
    // propagateDependentForecastDates(). That is the only path that writes
    // forecast columns.
    if (dueDate !== undefined) {
      const parsed = dueDate ? parseToUTCDate(dueDate) : null;
      updateData.dueDate = parsed;
      updateData.baselineDueDate = parsed;
    }
    if (estimatedHours !== undefined) updateData.estimatedHours = estimatedHours;
    if (priority !== undefined) updateData.priority = priority;
    
    if (status !== undefined) {
      updateData.status = status;
      
      // Auto-set completedAt when marking completed
      if (status === 'completed') {
        updateData.completedAt = new Date();
        // Review fields will be set separately using raw MongoDB
      }
    }
    
    if (startDate !== undefined) {
      const parsed = startDate ? parseToUTCDate(startDate) : null;
      updateData.startDate = parsed;
      updateData.baselineStartDate = parsed;
    }
    
    // Update subtask using Prisma (regular fields only, exclude reviewedAt and submittedForReviewAt)
    const updated = await prisma.subtask.update({
      where: { id },
      data: updateData,
      select: {
        id: true,
        title: true,
        description: true,
        status: true,
        priority: true,
        assigneeId: true,
        createdById: true,
        startDate: true,
        dueDate: true,
        baselineStartDate: true,
        baselineDueDate: true,
        forecastStartDate: true,
        forecastDueDate: true,
        estimatedHours: true,
        actualHours: true,
        completedAt: true,
        orderIndex: true,
        createdAt: true,
        updatedAt: true,
        assignee: { select: { id: true, name: true, email: true } }
      }
    });
    
    // Handle review fields separately using raw MongoDB (workaround for Prisma 6.19.2 bug)
    if (status === 'completed' && existing.status !== 'completed') {
      if (!existing.parentTaskId) {
        console.error(`[updateSubtask] Subtask ${id} has no parentTaskId`);
        res.status(500).json({ error: 'Subtask has no parent task' });
        return;
      }
      
      const parentTask = await prisma.task.findUnique({
        where: { id: existing.parentTaskId },
        select: { approvalType: true },
      });
      
      if (parentTask && parentTask.approvalType && parentTask.approvalType !== 'none') {
        // Auto-submit for review using raw MongoDB
        // Note: MongoDB auto-converts string to ObjectId for _id field
        try {
          const result = await prisma.$runCommandRaw({
            update: 'subtasks',
            updates: [
              {
                q: { _id: id },
                u: {
                  $set: {
                    reviewStatus: 'pending_review',
                    submittedForReviewAt: { $date: new Date().toISOString() },
                  },
                  $push: {
                    reviewHistory: {
                      action: 'auto_submitted',
                      userId,
                      userName: req.user!.name,
                      timestamp: new Date().toISOString(),
                    }
                  }
                }
              }
            ]
          });
          console.log(`[updateSubtask] Auto-submitted subtask ${id} for review. Result:`, result);
        } catch (autoSubmitError: any) {
          console.error(`[updateSubtask] Failed to auto-submit subtask ${id} for review:`, autoSubmitError);
          // Don't fail the update - just log the error
        }
      }
    }
    
    // If reverting from completed to in_progress, reset review status
    if (status === 'in_progress' && existing.status === 'completed') {
      await prisma.$runCommandRaw({
        update: 'subtasks',
        updates: [
          {
            q: { _id: id },
            u: {
              $set: {
                reviewStatus: 'not_submitted',
                submittedForReviewAt: null,
              }
            }
          }
        ]
      });
    }
    
    // Use transaction-based status update for atomicity
    if (status && status !== existing.status) {
      // Prepare update data
      const cascadeUpdateData: any = {};
      if (status === 'in_progress' && existing.status !== 'in_progress') {
        // Do not mutate baseline start/due on task start.
        // Actual start is inferred from status/activity history in planning metrics.
      }
      if (status === 'completed') {
        cascadeUpdateData.completedAt = new Date();
      }
      
      // Use transaction-based cascade update
      await updateSubtaskStatusWithCascade(id, status, userId, cascadeUpdateData);
      
      // Log activity
      await logSubtaskActivity(id, userId, 'status_changed', {
        from: existing.status,
        to: status
      });
    } else {
      // If status didn't change, still update other fields and parent status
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
    }
    
    if (
      status !== undefined ||
      startDate !== undefined ||
      dueDate !== undefined ||
      estimatedHours !== undefined
    ) {
      await propagateDependentForecastDates(id, req.user!.organizationId);
    }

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
    
    const deleteDecision = await authorizeSubtask(
      buildAuthorizedContext(req),
      id,
      'delete',
      true,
    );
    if (!deleteDecision.allowed) {
      res.status(403).json({ error: deleteDecision.reason });
      return;
    }
    
    // Check if other subtasks depend on this
    if (subtask.blocking.length > 0) {
      res.status(400).json({ 
        error: 'Cannot delete subtask that other subtasks depend on. Remove dependencies first.' 
      });
      return;
    }
    
    // Delete all related records first (relations use onDelete: NoAction)
    await prisma.$transaction([
      prisma.subtaskChecklistItem.deleteMany({ where: { subtaskId: id } }),
      prisma.subtaskAttachment.deleteMany({ where: { subtaskId: id } }),
      prisma.subtaskActivity.deleteMany({ where: { subtaskId: id } }),
      prisma.subtaskComment.deleteMany({ where: { subtaskId: id } }),
      prisma.subtaskDependency.deleteMany({ where: { OR: [{ subtaskId: id }, { dependsOnId: id }] } }),
      prisma.subtask.delete({ where: { id } }),
    ]);
    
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

    const dependencyDecision = await authorizeSubtask(
      buildAuthorizedContext(req),
      id,
      'edit',
      true,
    );
    if (!dependencyDecision.allowed) {
      res.status(403).json({ error: dependencyDecision.reason });
      return;
    }
    
    if (subtask.parentTaskId !== dependsOn.parentTaskId) {
      res.status(400).json({ 
        error: 'Dependencies must be within the same parent task' 
      });
      return;
    }
    
    // Enhanced circular dependency check
    // First check if adding this specific dependency creates a cycle
    const hasCircular = await hasCircularDependency(id, dependsOnId);
    if (hasCircular) {
      res.status(400).json({ 
        error: 'Circular dependency detected. This would create an infinite loop.',
        message: `Adding dependency from "${subtask.title}" to "${dependsOn.title}" would create a circular dependency.`
      });
      return;
    }
    
    // Also check for existing cycles in the entire graph (comprehensive check)
    const { hasCycle, cycles } = await detectAllCycles(subtask.parentTaskId);
    if (hasCycle) {
      // Warn but don't block - the new dependency might not be part of the cycle
      console.warn(`[Dependency Warning] Task ${subtask.parentTaskId} has existing cycles:`, cycles);
    }
    
    // Validate dependency type makes sense (now supports all types: FS, SS, FF, SF)
    const validation = validateDependencyTypes(
      subtask.status,
      dependsOn.status,
      type as 'finish_to_start' | 'start_to_start' | 'finish_to_finish' | 'start_to_finish'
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

    await propagateDependentForecastDates(id, req.user!.organizationId);
    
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

    const dependencyDecision = await authorizeSubtask(
      buildAuthorizedContext(req),
      id,
      'edit',
      true,
    );
    if (!dependencyDecision.allowed) {
      res.status(403).json({ error: dependencyDecision.reason });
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

    await propagateDependentForecastDates(id, req.user!.organizationId);
    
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
// EDIT / DELETE OWN COMMENT
// ============================================
// Load a subtask comment and confirm the current user authored it.
const loadOwnSubtaskComment = async (req: AuthRequest, res: Response) => {
  const { id, commentId } = req.params;
  const userId = req.user!.userId;

  const comment = await prisma.subtaskComment.findUnique({ where: { id: commentId } });

  if (!comment || comment.subtaskId !== id) {
    res.status(404).json({ error: 'Comment not found' });
    return null;
  }

  if (comment.userId !== userId) {
    res.status(403).json({ error: 'You can only modify your own comments' });
    return null;
  }

  return comment;
};

export const updateComment = async (req: AuthRequest, res: Response) => {
  try {
    const { content } = req.body;

    if (typeof content !== 'string' || content.trim() === '') {
      res.status(400).json({ error: 'Comment content is required' });
      return;
    }

    const existing = await loadOwnSubtaskComment(req, res);
    if (!existing) return;

    const updated = await prisma.subtaskComment.update({
      where: { id: existing.id },
      data: { content: content.trim(), editedAt: new Date() },
      include: {
        user: { select: { id: true, name: true } }
      }
    });

    res.json(updated);
  } catch (error) {
    console.error('Error updating comment:', error);
    res.status(500).json({ error: 'Failed to update comment' });
  }
};

export const deleteComment = async (req: AuthRequest, res: Response) => {
  try {
    const existing = await loadOwnSubtaskComment(req, res);
    if (!existing) return;

    await prisma.subtaskComment.delete({ where: { id: existing.id } });

    res.json({ message: 'Comment deleted' });
  } catch (error) {
    console.error('Error deleting comment:', error);
    res.status(500).json({ error: 'Failed to delete comment' });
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
    
    const where: Record<string, unknown> = { assigneeId: userId };
    if (organizationId) {
      where.organizationId = organizationId;
    }
    
    if (status) {
      where.status = status;
    }
    
    if (overdue === 'true') {
      where.dueDate = { lt: new Date() };
      where.status = { not: 'completed' };
    }
    
    // Exclude reviewedAt and submittedForReviewAt (stored as strings, causes Prisma error)
    const subtasks = await prisma.subtask.findMany({
      where,
      select: {
        id: true,
        parentTaskId: true,
        title: true,
        description: true,
        status: true,
        priority: true,
        assigneeId: true,
        createdById: true,
        startDate: true,
        dueDate: true,
        baselineStartDate: true,
        baselineDueDate: true,
        forecastStartDate: true,
        forecastDueDate: true,
        estimatedHours: true,
        actualHours: true,
        orderIndex: true,
        createdAt: true,
        updatedAt: true,
        parentTask: {
          select: {
            id: true,
            title: true,
            status: true,
            assignee: { select: { id: true, name: true } },
            creator: { select: { id: true, name: true } },
            project: { select: { id: true, name: true, color: true } }
          }
        },
        assignee: {
          select: {
            id: true,
            name: true,
            email: true,
            departmentId: true,
            department: { select: { id: true, name: true } },
          },
        },
        createdBy: {
          select: {
            id: true,
            name: true,
            email: true,
          },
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
// GET CRITICAL PATH
// ============================================
export const getCriticalPath = async (req: AuthRequest, res: Response) => {
  try {
    const { parentTaskId } = req.params;
    const userId = req.user!.userId;
    
    // Verify parent task exists and user has access
    const task = await prisma.task.findUnique({
      where: { id: parentTaskId },
      select: { creatorId: true, assigneeId: true }
    });
    
    if (!task) {
      res.status(404).json({ error: 'Parent task not found' });
      return;
    }
    
    const hasAccess = task.creatorId === userId || 
                      task.assigneeId === userId || 
                      req.user!.role === 'admin';
    
    if (!hasAccess) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
    
    const criticalPath = await calculateCriticalPath(parentTaskId);
    
    res.json(criticalPath);
  } catch (error) {
    console.error('Error calculating critical path:', error);
    res.status(500).json({ error: 'Failed to calculate critical path' });
  }
};

// ============================================
// CHECK FOR DEADLOCKS
// ============================================
export const checkDeadlocks = async (req: AuthRequest, res: Response) => {
  try {
    const { parentTaskId } = req.params;
    const userId = req.user!.userId;
    
    // Verify parent task exists and user has access
    const task = await prisma.task.findUnique({
      where: { id: parentTaskId },
      select: { id: true, title: true, creatorId: true, assigneeId: true }
    });
    
    if (!task) {
      res.status(404).json({ error: 'Parent task not found' });
      return;
    }
    
    const hasAccess = task.creatorId === userId || 
                      task.assigneeId === userId || 
                      req.user!.role === 'admin';
    
    if (!hasAccess) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
    
    const { hasCycle, cycles, affectedSubtasks } = await detectAllCycles(parentTaskId);
    
    // Get subtask details for better reporting
    const subtaskDetails = affectedSubtasks.length > 0
      ? await prisma.subtask.findMany({
          where: { id: { in: affectedSubtasks } },
          select: { id: true, title: true, status: true }
        })
      : [];
    
    res.json({
      hasDeadlock: hasCycle,
      cycles: cycles.map(cycle => cycle.join(' → ')),
      affectedSubtasks: subtaskDetails,
      message: hasCycle
        ? `Deadlock detected: ${cycles.length} circular dependency chain(s) found affecting ${affectedSubtasks.length} subtask(s)`
        : 'No deadlocks detected'
    });
  } catch (error) {
    console.error('Error checking for deadlocks:', error);
    res.status(500).json({ error: 'Failed to check for deadlocks' });
  }
};

// ============================================
// REBASELINE SUBTASK
// ============================================
//
// Explicit re-baseline action: takes a NEW committed baseline for a subtask,
// records the previous baseline in audit history, and recomputes forecast.
// This is the ONLY supported way to change the baseline after creation.
//
// Body:
//   { startDate?: 'YYYY-MM-DD', dueDate?: 'YYYY-MM-DD', reason?: string }
// If startDate / dueDate are omitted, the current forecast values are promoted
// to baseline (a common PM workflow: "lock in what we now think will happen").
export const rebaselineSubtask = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { startDate, dueDate, reason } = req.body;
    const userId = req.user!.userId;

    const existing = await prisma.subtask.findUnique({
      where: { id },
      select: {
        id: true,
        baselineStartDate: true,
        baselineDueDate: true,
        forecastStartDate: true,
        forecastDueDate: true,
        startDate: true,
        dueDate: true,
        parentTask: { select: { creatorId: true, assigneeId: true, dueDate: true } },
        assigneeId: true,
        organizationId: true,
      },
    });

    if (!existing) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }

    const canRebaseline =
      existing.parentTask.creatorId === userId ||
      existing.parentTask.assigneeId === userId ||
      req.user!.role === 'admin';
    if (!canRebaseline) {
      res.status(403).json({ error: 'Permission denied. Only task creator, assignee, or admin can re-baseline.' });
      return;
    }

    const newStart =
      startDate !== undefined
        ? (startDate ? parseToUTCDate(startDate) : null)
        : (existing.forecastStartDate ?? existing.baselineStartDate ?? existing.startDate ?? null);
    const newDue =
      dueDate !== undefined
        ? (dueDate ? parseToUTCDate(dueDate) : null)
        : (existing.forecastDueDate ?? existing.baselineDueDate ?? existing.dueDate ?? null);

    if (newStart && newDue && newStart > newDue) {
      res.status(400).json({ error: 'Start date cannot be later than due date' });
      return;
    }
    if (existing.parentTask.dueDate && newDue && newDue > existing.parentTask.dueDate) {
      res.status(400).json({ error: 'Subtask due date cannot be later than parent task due date' });
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.subtaskBaselineHistory.create({
        data: {
          subtaskId: id,
          previousStartDate: existing.baselineStartDate ?? existing.startDate ?? null,
          previousDueDate: existing.baselineDueDate ?? existing.dueDate ?? null,
          newStartDate: newStart,
          newDueDate: newDue,
          rebaselinedById: userId,
          reason: reason || null,
        },
      });
      await tx.subtask.update({
        where: { id },
        data: {
          startDate: newStart,
          dueDate: newDue,
          baselineStartDate: newStart,
          baselineDueDate: newDue,
        },
      });
    });

    await logSubtaskActivity(id, userId, 'rebaselined', {
      previousStartDate: existing.baselineStartDate ?? existing.startDate ?? null,
      previousDueDate: existing.baselineDueDate ?? existing.dueDate ?? null,
      newStartDate: newStart,
      newDueDate: newDue,
      reason: reason || null,
    });

    // Forecast recomputes from the new baseline + actual + dependencies.
    await propagateDependentForecastDates(id, existing.organizationId || req.user!.organizationId);

    const updated = await prisma.subtask.findUnique({
      where: { id },
      select: {
        id: true,
        startDate: true,
        dueDate: true,
        baselineStartDate: true,
        baselineDueDate: true,
        forecastStartDate: true,
        forecastDueDate: true,
      },
    });
    res.json(updated);
  } catch (error) {
    console.error('Error re-baselining subtask:', error);
    res.status(500).json({ error: 'Failed to re-baseline subtask' });
  }
};

// ============================================
// SET SCHEDULE MODE (auto | manual)
// ============================================
export const setSubtaskScheduleMode = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { mode } = req.body;
    const userId = req.user!.userId;
    if (mode !== 'auto' && mode !== 'manual') {
      res.status(400).json({ error: 'mode must be "auto" or "manual"' });
      return;
    }

    const existing = await prisma.subtask.findUnique({
      where: { id },
      select: {
        assigneeId: true,
        parentTask: { select: { creatorId: true, assigneeId: true } },
        organizationId: true,
      },
    });
    if (!existing) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }
    const canEdit =
      existing.assigneeId === userId ||
      existing.parentTask.creatorId === userId ||
      existing.parentTask.assigneeId === userId ||
      req.user!.role === 'admin';
    if (!canEdit) {
      res.status(403).json({ error: 'Permission denied' });
      return;
    }

    // Use raw MongoDB to support deployments where schema generate hasn't run yet.
    await prisma.$runCommandRaw({
      update: 'subtasks',
      updates: [{ q: { _id: id }, u: { $set: { scheduleMode: mode } } }],
    });

    await logSubtaskActivity(id, userId, 'schedule_mode_changed', { mode });

    // Switching back to auto should immediately recompute the forecast.
    if (mode === 'auto') {
      await propagateDependentForecastDates(id, existing.organizationId || req.user!.organizationId);
    }

    res.json({ id, scheduleMode: mode });
  } catch (error) {
    console.error('Error setting schedule mode:', error);
    res.status(500).json({ error: 'Failed to set schedule mode' });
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

