/**
 * Momentum OS v2 — pure business rules.
 * No DB writes. Call sites / momentumEvents decide when to award.
 */

import { fromZonedTime } from 'date-fns-tz';
import { MomentumConfig, MomentumPointKey } from './momentumConfigTypes';

const pad2 = (n: number): string => String(n).padStart(2, '0');

export type TimelinessClass = 'early' | 'on_time' | 'late';

export type AwardCandidate = {
  signalType: string;
  pointKey: MomentumPointKey;
  userId: string;
  dedupeKey: string;
  sourceType?: string;
  sourceId?: string;
  metadata?: Record<string, unknown>;
};

/** End of the due calendar day in the organization timezone (inclusive deadline). */
export function getOrgLocalDeadlineEnd(
  dueDate: Date,
  timezone: string
): Date {
  const year = dueDate.getUTCFullYear();
  const month = dueDate.getUTCMonth() + 1;
  const day = dueDate.getUTCDate();
  const localIso = `${year}-${pad2(month)}-${pad2(day)}T23:59:59.999`;
  return fromZonedTime(localIso, timezone);
}

export function classifyTimeliness(input: {
  submittedAt: Date;
  dueDate: Date | null | undefined;
  timezone: string;
  earlyThresholdHours: number;
}): TimelinessClass | null {
  if (!input.dueDate) return null;
  const deadline = getOrgLocalDeadlineEnd(input.dueDate, input.timezone);
  const earlyMs = Math.max(0, input.earlyThresholdHours) * 60 * 60 * 1000;
  const earlyCutoff = new Date(deadline.getTime() - earlyMs);

  if (input.submittedAt.getTime() <= earlyCutoff.getTime()) return 'early';
  if (input.submittedAt.getTime() <= deadline.getTime()) return 'on_time';
  return 'late';
}

export function isClearCreation(input: {
  description?: string | null;
  assigneeId?: string | null;
  dueDate?: Date | null;
  minDescriptionLength?: number;
}): boolean {
  const min = input.minDescriptionLength ?? 40;
  const desc = typeof input.description === 'string' ? input.description.trim() : '';
  return desc.length >= min && Boolean(input.assigneeId) && Boolean(input.dueDate);
}

export function isMeaningfulComment(input: {
  content?: string | null;
  minLength?: number;
}): boolean {
  const min = input.minLength ?? 20;
  const text = typeof input.content === 'string' ? input.content.trim() : '';
  return text.length >= min;
}

export function isFastAck(input: {
  hoursSinceAssignment: number;
  windowHours?: number;
}): boolean {
  const window = input.windowHours ?? 24;
  return (
    Number.isFinite(input.hoursSinceAssignment) &&
    input.hoursSinceAssignment >= 0 &&
    input.hoursSinceAssignment <= window
  );
}

/**
 * Derive approval activation time for SLA.
 * Returns null when confidence is low — caller must skip SLA award.
 */
export function deriveApprovalActivationAt(input: {
  levelOrder: number;
  approvers: Array<{
    id: string;
    levelOrder: number;
    status: string;
    actionAt: Date | null;
  }>;
  /** Latest submitted_for_approval time for this submission cycle. */
  submissionAt: Date | null;
}): { activatedAt: Date; confidence: 'high' } | { activatedAt: null; confidence: 'low'; reason: string } {
  const { levelOrder, approvers, submissionAt } = input;

  const sameLevel = approvers.filter((a) => a.levelOrder === levelOrder);
  if (sameLevel.length !== 1) {
    return {
      activatedAt: null,
      confidence: 'low',
      reason: 'ambiguous_same_level_approvers',
    };
  }

  if (levelOrder <= 1) {
    if (!submissionAt) {
      return { activatedAt: null, confidence: 'low', reason: 'missing_submission_anchor' };
    }
    return { activatedAt: submissionAt, confidence: 'high' };
  }

  const previous = approvers.filter((a) => a.levelOrder === levelOrder - 1);
  if (previous.length !== 1) {
    return {
      activatedAt: null,
      confidence: 'low',
      reason: 'ambiguous_previous_level',
    };
  }
  const prev = previous[0];
  if (prev.status !== 'approved' || !prev.actionAt) {
    return {
      activatedAt: null,
      confidence: 'low',
      reason: 'previous_level_not_approved_with_actionAt',
    };
  }
  return { activatedAt: prev.actionAt, confidence: 'high' };
}

export function isWithinSla(input: {
  activatedAt: Date;
  decisionAt: Date;
  slaHours: number;
}): boolean {
  const limitMs = Math.max(0, input.slaHours) * 60 * 60 * 1000;
  return input.decisionAt.getTime() - input.activatedAt.getTime() <= limitMs;
}

export type OverdueAttribution =
  | { attributable: true; userId: string }
  | { attributable: false; reason: string };

/** Uncertain attribution → no penalty. */
export function evaluateOverdueAttribution(input: {
  assigneeId?: string | null;
  assigneeType?: string | null;
  statusBeforeOverdue: string;
  hasBlockedSubtasks: boolean;
  hasPendingDueDateRequest: boolean;
}): OverdueAttribution {
  if (!['open', 'in_progress'].includes(input.statusBeforeOverdue)) {
    return { attributable: false, reason: 'status_not_assignee_controlled' };
  }
  if (input.hasPendingDueDateRequest) {
    return { attributable: false, reason: 'pending_due_date_extension' };
  }
  if (input.hasBlockedSubtasks) {
    return { attributable: false, reason: 'blocked_subtask_dependencies' };
  }
  if (!input.assigneeId) {
    return { attributable: false, reason: 'missing_assignee' };
  }
  if (input.assigneeType === 'department') {
    return { attributable: false, reason: 'department_queue_unresolved' };
  }
  return { attributable: true, userId: input.assigneeId };
}

export function buildClearCreationAwards(input: {
  userId: string;
  taskId: string;
  description?: string | null;
  assigneeId?: string | null;
  dueDate?: Date | null;
}): AwardCandidate[] {
  if (!isClearCreation(input)) return [];
  return [
    {
      signalType: 'clear_creation',
      pointKey: 'clear_creation',
      userId: input.userId,
      dedupeKey: `clear_creation:${input.taskId}`,
      sourceType: 'task',
      sourceId: input.taskId,
    },
  ];
}

export function buildCommentAwards(input: {
  userId: string;
  taskId: string;
  commentId: string;
  content: string;
  isParticipant: boolean;
  dayKey: string; // YYYY-MM-DD in org TZ for daily cap key
}): AwardCandidate[] {
  if (!input.isParticipant) return [];
  if (!isMeaningfulComment({ content: input.content })) return [];
  return [
    {
      signalType: 'meaningful_comment',
      pointKey: 'meaningful_comment',
      userId: input.userId,
      // Cap: one meaningful-comment award per user per task per day
      dedupeKey: `meaningful_comment:${input.taskId}:${input.userId}:${input.dayKey}`,
      sourceType: 'comment',
      sourceId: input.commentId,
      metadata: { length: input.content.trim().length },
    },
  ];
}

export function buildFastAckAwards(input: {
  userId: string;
  taskId: string;
  assigneeId?: string | null;
  hoursSinceAssignment: number;
}): AwardCandidate[] {
  if (!input.assigneeId || input.assigneeId !== input.userId) return [];
  if (!isFastAck({ hoursSinceAssignment: input.hoursSinceAssignment })) return [];
  return [
    {
      signalType: 'fast_ack',
      pointKey: 'fast_ack',
      userId: input.userId,
      // Once per task+assignee assignment (reopen uses same key unless cycle added later)
      dedupeKey: `fast_ack:${input.taskId}:${input.assigneeId}`,
      sourceType: 'task',
      sourceId: input.taskId,
    },
  ];
}

export function buildCompletionAwards(input: {
  assigneeId: string | null | undefined;
  taskId: string;
  submissionIndex: number;
  timeliness: TimelinessClass | null;
  isFirstPass: boolean;
}): AwardCandidate[] {
  if (!input.assigneeId) return [];
  const idx = Math.max(1, input.submissionIndex);
  const awards: AwardCandidate[] = [
    {
      signalType: 'task_completed',
      pointKey: 'task_completed',
      userId: input.assigneeId,
      dedupeKey: `completed:${input.taskId}:${idx}`,
      sourceType: 'task',
      sourceId: input.taskId,
      metadata: { submissionIndex: idx },
    },
  ];

  if (input.timeliness === 'early') {
    awards.push({
      signalType: 'completed_early',
      pointKey: 'completed_early',
      userId: input.assigneeId,
      dedupeKey: `completed_early:${input.taskId}:${idx}`,
      sourceType: 'task',
      sourceId: input.taskId,
    });
  } else if (input.timeliness === 'on_time') {
    awards.push({
      signalType: 'completed_on_time',
      pointKey: 'completed_on_time',
      userId: input.assigneeId,
      dedupeKey: `completed_on_time:${input.taskId}:${idx}`,
      sourceType: 'task',
      sourceId: input.taskId,
    });
  } else if (input.timeliness === 'late') {
    awards.push({
      signalType: 'completed_late',
      pointKey: 'completed_late',
      userId: input.assigneeId,
      dedupeKey: `completed_late:${input.taskId}:${idx}`,
      sourceType: 'task',
      sourceId: input.taskId,
    });
  }

  if (input.isFirstPass) {
    awards.push({
      signalType: 'first_pass',
      pointKey: 'first_pass',
      userId: input.assigneeId,
      dedupeKey: `first_pass:${input.taskId}:${idx}`,
      sourceType: 'task',
      sourceId: input.taskId,
    });
  }

  return awards;
}

export function buildOverdueAwards(input: {
  taskId: string;
  attribution: OverdueAttribution;
}): AwardCandidate[] {
  if (!input.attribution.attributable) return [];
  return [
    {
      signalType: 'task_overdue',
      pointKey: 'task_overdue',
      userId: input.attribution.userId,
      dedupeKey: `overdue:${input.taskId}`,
      sourceType: 'task',
      sourceId: input.taskId,
    },
  ];
}

export function buildApprovalSlaAwards(input: {
  config: Pick<MomentumConfig, 'slaAwardsEnabled' | 'approvalSlaHours'>;
  approverUserId: string;
  taskApproverId: string;
  decisionAttempt: number;
  decisionAt: Date;
  decisionKind: 'approved' | 'rejected' | 'changes_requested';
  hasReason: boolean;
  activation: ReturnType<typeof deriveApprovalActivationAt>;
}): AwardCandidate[] {
  if (!input.config.slaAwardsEnabled) return [];
  // Reject-without-reason is not a "legitimate decision" for SLA points.
  if (
    (input.decisionKind === 'rejected' || input.decisionKind === 'changes_requested') &&
    !input.hasReason
  ) {
    return [];
  }
  if (input.activation.confidence !== 'high' || !input.activation.activatedAt) return [];
  if (
    !isWithinSla({
      activatedAt: input.activation.activatedAt,
      decisionAt: input.decisionAt,
      slaHours: input.config.approvalSlaHours,
    })
  ) {
    return [];
  }

  return [
    {
      signalType: 'approval_within_sla',
      pointKey: 'approval_within_sla',
      userId: input.approverUserId,
      dedupeKey: `approval_sla:${input.taskApproverId}:${input.decisionAttempt}`,
      sourceType: 'task_approver',
      sourceId: input.taskApproverId,
      metadata: { decisionKind: input.decisionKind },
    },
  ];
}

/** Format a UTC instant as YYYY-MM-DD in the given IANA timezone. */
export function formatDayKeyInTimezone(date: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}
