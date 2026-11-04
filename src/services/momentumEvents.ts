/**
 * Momentum OS v2 event dispatcher.
 * Loads org context, builds award candidates via momentumRules, persists via awardMomentumSignal.
 * No-ops when Momentum is disabled or engineVersion !== 'v2'.
 */

import prisma from '../database';
import { getMomentumConfig, isMomentumV2Active } from './momentumConfigService';
import { awardMomentumSignal } from './momentumAwardService';
import {
  AwardCandidate,
  buildApprovalSlaAwards,
  buildClearCreationAwards,
  buildCommentAwards,
  buildCompletionAwards,
  buildFastAckAwards,
  buildOverdueAwards,
  classifyTimeliness,
  deriveApprovalActivationAt,
  evaluateOverdueAttribution,
  formatDayKeyInTimezone,
} from './momentumRules';
import { MomentumConfig } from './momentumConfigTypes';

async function grantAwards(
  organizationId: string,
  config: MomentumConfig,
  candidates: AwardCandidate[]
): Promise<void> {
  for (const c of candidates) {
    const weight = config.points[c.pointKey] ?? 0;
    if (weight === 0) continue;
    await awardMomentumSignal({
      organizationId,
      userId: c.userId,
      signalType: c.signalType,
      dedupeKey: c.dedupeKey,
      weight,
      sourceType: c.sourceType,
      sourceId: c.sourceId,
      metadata: c.metadata,
    });
  }
}

async function countSubmissions(taskId: string): Promise<number> {
  return prisma.taskActivity.count({
    where: { taskId, action: 'submitted_for_approval' },
  });
}

async function latestSubmissionAt(taskId: string): Promise<Date | null> {
  const row = await prisma.taskActivity.findFirst({
    where: { taskId, action: 'submitted_for_approval' },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  return row?.createdAt ?? null;
}

async function hasFailedSubmissionCycle(taskId: string): Promise<boolean> {
  const bad = await prisma.taskActivity.findFirst({
    where: {
      taskId,
      action: { in: ['rejected', 'changes_requested'] },
    },
    select: { id: true },
  });
  return Boolean(bad);
}

/** Task created — clear creation only (no raw create points under v2). */
export async function onMomentumTaskCreated(input: {
  organizationId?: string | null;
  userId: string;
  taskId: string;
  description?: string | null;
  assigneeId?: string | null;
  dueDate?: Date | null;
}): Promise<void> {
  try {
    const organizationId = input.organizationId;
    if (!organizationId || !(await isMomentumV2Active(organizationId))) return;

    const config = await getMomentumConfig(organizationId);
    const awards = buildClearCreationAwards({
      userId: input.userId,
      taskId: input.taskId,
      description: input.description,
      assigneeId: input.assigneeId,
      dueDate: input.dueDate,
    });
    await grantAwards(organizationId, config, awards);
  } catch (error: any) {
    console.error('[MomentumEvents] onMomentumTaskCreated failed:', error?.message);
  }
}

/** Final task completion (all approvers done, or equivalent admin completion). */
export async function onMomentumTaskCompleted(input: {
  taskId: string;
  /** Approver who closed the chain (for SLA); completion points go to assignee. */
  actingApproverUserId?: string | null;
  taskApproverId?: string | null;
  rejectionReason?: string | null;
}): Promise<void> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: input.taskId },
      select: {
        id: true,
        organizationId: true,
        assigneeId: true,
        dueDate: true,
        status: true,
      },
    });
    if (!task?.organizationId) return;
    if (!(await isMomentumV2Active(task.organizationId))) return;

    const config = await getMomentumConfig(task.organizationId);
    const submissionIndex = Math.max(1, await countSubmissions(task.id));
    const submittedAt = await latestSubmissionAt(task.id);
    const timeliness = submittedAt
      ? classifyTimeliness({
          submittedAt,
          dueDate: task.dueDate,
          timezone: config.timezone,
          earlyThresholdHours: config.earlyThresholdHours,
        })
      : null;
    const isFirstPass = !(await hasFailedSubmissionCycle(task.id));

    const completionAwards = buildCompletionAwards({
      assigneeId: task.assigneeId,
      taskId: task.id,
      submissionIndex,
      timeliness,
      isFirstPass,
    });
    await grantAwards(task.organizationId, config, completionAwards);

    // Approver SLA for the closing decision (approve).
    if (input.actingApproverUserId && input.taskApproverId) {
      await awardApprovalSlaForDecision({
        organizationId: task.organizationId,
        taskId: task.id,
        approverUserId: input.actingApproverUserId,
        taskApproverId: input.taskApproverId,
        decisionKind: 'approved',
        hasReason: true,
        decisionAt: new Date(),
      });
    }
  } catch (error: any) {
    console.error('[MomentumEvents] onMomentumTaskCompleted failed:', error?.message);
  }
}

async function awardApprovalSlaForDecision(input: {
  organizationId: string;
  taskId: string;
  approverUserId: string;
  taskApproverId: string;
  decisionKind: 'approved' | 'rejected' | 'changes_requested';
  hasReason: boolean;
  decisionAt: Date;
}): Promise<void> {
  const config = await getMomentumConfig(input.organizationId);
  if (!config.slaAwardsEnabled) return;

  const approvers = await prisma.taskApprover.findMany({
    where: { taskId: input.taskId },
    select: { id: true, levelOrder: true, status: true, actionAt: true },
    orderBy: { levelOrder: 'asc' },
  });
  const current = approvers.find((a) => a.id === input.taskApproverId);
  if (!current) return;

  const sameLevelCount = approvers.filter((a) => a.levelOrder === current.levelOrder).length;
  // Ambiguous parallel levels → skip.
  if (sameLevelCount !== 1) return;

  const submissionAt = await latestSubmissionAt(input.taskId);
  const activation = deriveApprovalActivationAt({
    levelOrder: current.levelOrder,
    approvers,
    submissionAt,
  });

  const priorDecisions = await prisma.momentumAwardClaim.count({
    where: {
      organizationId: input.organizationId,
      signalType: 'approval_within_sla',
      sourceId: input.taskApproverId,
    },
  }).catch(() => 0);

  const awards = buildApprovalSlaAwards({
    config,
    approverUserId: input.approverUserId,
    taskApproverId: input.taskApproverId,
    decisionAttempt: priorDecisions + 1,
    decisionAt: input.decisionAt,
    decisionKind: input.decisionKind,
    hasReason: input.hasReason,
    activation,
  });
  await grantAwards(input.organizationId, config, awards);
}

/** Intermediate or final approval / rejection decision (SLA only for non-complete paths). */
export async function onMomentumApprovalDecision(input: {
  taskId: string;
  organizationId?: string | null;
  approverUserId: string;
  taskApproverId: string;
  decisionKind: 'approved' | 'rejected' | 'changes_requested';
  hasReason: boolean;
  /** When true, completion awards are handled by onMomentumTaskCompleted. */
  isFinalCompletion?: boolean;
}): Promise<void> {
  try {
    let organizationId = input.organizationId ?? null;
    if (!organizationId) {
      const task = await prisma.task.findUnique({
        where: { id: input.taskId },
        select: { organizationId: true },
      });
      organizationId = task?.organizationId ?? null;
    }
    if (!organizationId || !(await isMomentumV2Active(organizationId))) return;

    if (input.isFinalCompletion) {
      await onMomentumTaskCompleted({
        taskId: input.taskId,
        actingApproverUserId: input.approverUserId,
        taskApproverId: input.taskApproverId,
      });
      return;
    }

    await awardApprovalSlaForDecision({
      organizationId,
      taskId: input.taskId,
      approverUserId: input.approverUserId,
      taskApproverId: input.taskApproverId,
      decisionKind: input.decisionKind,
      hasReason: input.hasReason,
      decisionAt: new Date(),
    });
  } catch (error: any) {
    console.error('[MomentumEvents] onMomentumApprovalDecision failed:', error?.message);
  }
}

export async function onMomentumCommentAdded(input: {
  organizationId?: string | null;
  userId: string;
  taskId: string;
  commentId: string;
  content: string;
  creatorId?: string | null;
  assigneeId?: string | null;
}): Promise<void> {
  try {
    const organizationId = input.organizationId;
    if (!organizationId || !(await isMomentumV2Active(organizationId))) return;

    const config = await getMomentumConfig(organizationId);
    const isParticipant =
      input.userId === input.creatorId ||
      input.userId === input.assigneeId ||
      (await prisma.taskApprover.findFirst({
        where: { taskId: input.taskId, approverUserId: input.userId },
        select: { id: true },
      })) != null;

    const awards = buildCommentAwards({
      userId: input.userId,
      taskId: input.taskId,
      commentId: input.commentId,
      content: input.content,
      isParticipant,
      dayKey: formatDayKeyInTimezone(new Date(), config.timezone),
    });
    await grantAwards(organizationId, config, awards);
  } catch (error: any) {
    console.error('[MomentumEvents] onMomentumCommentAdded failed:', error?.message);
  }
}

export async function onMomentumFastAck(input: {
  organizationId?: string | null;
  userId: string;
  taskId: string;
  assigneeId?: string | null;
  assignedAt: Date;
}): Promise<void> {
  try {
    const organizationId = input.organizationId;
    if (!organizationId || !(await isMomentumV2Active(organizationId))) return;

    const config = await getMomentumConfig(organizationId);
    const hoursSinceAssignment =
      (Date.now() - input.assignedAt.getTime()) / (1000 * 60 * 60);
    const awards = buildFastAckAwards({
      userId: input.userId,
      taskId: input.taskId,
      assigneeId: input.assigneeId,
      hoursSinceAssignment,
    });
    await grantAwards(organizationId, config, awards);
  } catch (error: any) {
    console.error('[MomentumEvents] onMomentumFastAck failed:', error?.message);
  }
}

/**
 * Called when the overdue cron flips a task to overdue.
 * Applies attribution gate — uncertain → no penalty.
 */
export async function onMomentumTaskOverdue(input: {
  taskId: string;
  statusBeforeOverdue: string;
}): Promise<void> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: input.taskId },
      select: {
        id: true,
        organizationId: true,
        assigneeId: true,
        assigneeType: true,
      },
    });
    if (!task?.organizationId) return;
    if (!(await isMomentumV2Active(task.organizationId))) return;

    const config = await getMomentumConfig(task.organizationId);

    const [blockedCount, pendingDueDate] = await Promise.all([
      prisma.subtask.count({
        where: { parentTaskId: task.id, status: 'blocked' },
      }),
      prisma.dueDateChangeRequest.findFirst({
        where: { taskId: task.id, status: 'pending' },
        select: { id: true },
      }),
    ]);

    const attribution = evaluateOverdueAttribution({
      assigneeId: task.assigneeId,
      assigneeType: task.assigneeType,
      statusBeforeOverdue: input.statusBeforeOverdue,
      hasBlockedSubtasks: blockedCount > 0,
      hasPendingDueDateRequest: Boolean(pendingDueDate),
    });

    if (!attribution.attributable) {
      console.log(
        `[MomentumEvents] Overdue penalty skipped for task ${task.id}: ${attribution.reason}`
      );
      return;
    }

    const awards = buildOverdueAwards({ taskId: task.id, attribution });
    await grantAwards(task.organizationId, config, awards);
  } catch (error: any) {
    console.error('[MomentumEvents] onMomentumTaskOverdue failed:', error?.message);
  }
}
