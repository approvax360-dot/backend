/**
 * Execution Activity — observable counts + all points (positive and negative)
 * for a chosen date range. Used by users (scope=me) and admins (scope=org / userId).
 *
 * PR D: team and person views use the same org-attribution rules so totals match.
 */

import prisma from '../database';
import { getMomentumConfig } from './momentumConfigService';
import { MomentumConfig } from './momentumConfigTypes';

export type ActivityScope = 'me' | 'org' | 'user';

export type ActivityRow = {
  key: string;
  label: string;
  /** Work events in the period (tasks / comments / approvals). */
  count: number;
  /** Scored signal events that feed points for this row. */
  scoredCount: number;
  /** Sum of MomentumSignal.weight (can be negative). */
  points: number;
  polarity: 'positive' | 'negative' | 'mixed' | 'neutral';
  /** When work count and scored count diverge (e.g. assignee completions vs signals). */
  note?: string | null;
};

export type SignalTypeRow = {
  signalType: string;
  label: string;
  count: number;
  points: number;
  /** True when excluded from v2 score totals (legacy volume noise). */
  legacyExcluded?: boolean;
};

export type ActivityEvent = {
  id: string;
  signalType: string;
  label: string;
  weight: number;
  createdAt: Date;
  sourceType: string | null;
  sourceId: string | null;
};

export type MemberActivityRow = {
  userId: string;
  name: string;
  email: string;
  counts: {
    created: number;
    commented: number;
    completed: number;
    approved: number;
    scoredCompleted: number;
  };
  points: {
    total: number;
    positive: number;
    negative: number;
  };
};

export type MomentumActivityReport = {
  from: string;
  to: string;
  scope: ActivityScope;
  userId: string | null;
  userName: string | null;
  timezone: string;
  scoringActive: boolean;
  engineVersion: 'legacy' | 'v2';
  totals: {
    eventCount: number;
    /** Events included in the score total (may exclude legacy noise under v2). */
    scoredEventCount: number;
    points: number;
    positivePoints: number;
    negativePoints: number;
  };
  activities: ActivityRow[];
  bySignalType: SignalTypeRow[];
  events: ActivityEvent[];
  members: MemberActivityRow[] | null;
  /** Explains count vs points when useful. */
  footnotes: string[];
};

/**
 * Legacy volume types that must not inflate execution scores when v2 is active.
 * Still listed in bifurcation with legacyExcluded=true.
 */
export const V2_SCORE_EXCLUDED_TYPES = new Set([
  'task_resubmitted',
  'task_forwarded',
  'task_created', // only clear_creation counts under v2
]);

const SIGNAL_LABELS: Record<string, string> = {
  task_created: 'Task created',
  clear_creation: 'Clear task creation',
  meaningful_comment: 'Meaningful comment',
  comment_added: 'Comment added',
  fast_ack: 'Fast acknowledgement',
  task_completed: 'Task completed',
  completed_early: 'Completed early',
  completed_on_time: 'Completed on time',
  completed_late: 'Completed late',
  task_overdue: 'Overdue penalty',
  approval_within_sla: 'Approval within SLA',
  first_pass: 'First-pass quality',
  task_forwarded: 'Task forwarded',
  task_resubmitted: 'Task resubmitted',
  due_date_requested: 'Due date requested',
  due_date_approved: 'Due date approved',
};

function labelFor(signalType: string): string {
  return SIGNAL_LABELS[signalType] || signalType.replace(/_/g, ' ');
}

function polarityOf(points: number): ActivityRow['polarity'] {
  if (points > 0) return 'positive';
  if (points < 0) return 'negative';
  return 'neutral';
}

function startOfDay(d: Date): Date {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

function endOfDay(d: Date): Date {
  const x = new Date(d);
  x.setHours(23, 59, 59, 999);
  return x;
}

function parseRange(fromRaw?: string, toRaw?: string): { from: Date; to: Date } {
  const to = toRaw ? endOfDay(new Date(toRaw)) : endOfDay(new Date());
  const from = fromRaw
    ? startOfDay(new Date(fromRaw))
    : startOfDay(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw new Error('Invalid from/to date');
  }
  if (from > to) {
    throw new Error('"from" must be on or before "to"');
  }
  const maxMs = 366 * 24 * 60 * 60 * 1000;
  if (to.getTime() - from.getTime() > maxMs) {
    throw new Error('Date range cannot exceed 366 days');
  }
  return { from, to };
}

type SignalRow = {
  id: string;
  userId: string;
  signalType: string;
  weight: number | null;
  createdAt: Date;
  sourceType: string | null;
  sourceId: string | null;
  organizationId?: string | null;
};

function countsTowardScore(signalType: string, scoringActive: boolean): boolean {
  if (!scoringActive) return true;
  return !V2_SCORE_EXCLUDED_TYPES.has(signalType);
}

function aggregateSignals(signals: SignalRow[], scoringActive: boolean) {
  let positivePoints = 0;
  let negativePoints = 0;
  let scoredEventCount = 0;
  const byType = new Map<string, { count: number; points: number }>();

  for (const s of signals) {
    const w = s.weight ?? 1;
    const cur = byType.get(s.signalType) ?? { count: 0, points: 0 };
    cur.count += 1;
    cur.points += w;
    byType.set(s.signalType, cur);

    if (!countsTowardScore(s.signalType, scoringActive)) continue;
    scoredEventCount += 1;
    if (w >= 0) positivePoints += w;
    else negativePoints += w;
  }

  return {
    positivePoints: Math.round(positivePoints),
    negativePoints: Math.round(negativePoints),
    totalPoints: Math.round(positivePoints + negativePoints),
    scoredEventCount,
    byType,
  };
}

function pointsForTypes(
  byType: Map<string, { count: number; points: number }>,
  types: string[]
): { count: number; points: number } {
  let count = 0;
  let points = 0;
  for (const t of types) {
    const row = byType.get(t);
    if (!row) continue;
    count += row.count;
    points += row.points;
  }
  return { count, points: Math.round(points) };
}

async function loadWorkCounts(userId: string, from: Date, to: Date) {
  const [created, commented, completedAsAssignee, approved] = await Promise.all([
    prisma.task.count({
      where: { creatorId: userId, createdAt: { gte: from, lte: to } },
    }),
    prisma.comment.count({
      where: { userId, createdAt: { gte: from, lte: to } },
    }),
    prisma.task.count({
      where: {
        assigneeId: userId,
        status: 'completed',
        updatedAt: { gte: from, lte: to },
      },
    }),
    prisma.taskApprover.count({
      where: {
        approverUserId: userId,
        status: 'approved',
        actionAt: { gte: from, lte: to },
      },
    }),
  ]);
  return { created, commented, completed: completedAsAssignee, approved };
}

function buildActivityRows(
  work: { created: number; commented: number; completed: number; approved: number },
  byType: Map<string, { count: number; points: number }>,
  scoringActive: boolean
): ActivityRow[] {
  const createdPts = pointsForTypes(byType, ['clear_creation', 'task_created']);
  const commentPts = pointsForTypes(byType, ['meaningful_comment', 'comment_added']);
  const completedPts = pointsForTypes(byType, ['task_completed', 'first_pass']);
  const earlyPts = pointsForTypes(byType, ['completed_early']);
  const onTimePts = pointsForTypes(byType, ['completed_on_time']);
  const latePts = pointsForTypes(byType, ['completed_late']);
  const overduePts = pointsForTypes(byType, ['task_overdue']);
  const approvedPts = pointsForTypes(byType, ['approval_within_sla']);
  const fastAckPts = pointsForTypes(byType, ['fast_ack']);

  const completedNote =
    work.completed !== completedPts.count
      ? scoringActive
        ? `Assignee completions: ${work.completed}. Scored completion signals: ${completedPts.count} (points go to assignee at final approval under v2).`
        : `Assignee completions: ${work.completed}. Scored completion signals: ${completedPts.count} (legacy credits the final approver, not always the assignee).`
      : null;

  const approvedNote =
    work.approved > 0 && approvedPts.points === 0
      ? 'Approval counts are decisions given. Points appear here only when SLA awards are enabled; legacy completion credits may show under Task completed instead.'
      : null;

  return [
    {
      key: 'created',
      label: 'Tasks created',
      count: work.created,
      scoredCount: createdPts.count,
      points: scoringActive
        ? pointsForTypes(byType, ['clear_creation']).points
        : createdPts.points,
      polarity: polarityOf(
        scoringActive
          ? pointsForTypes(byType, ['clear_creation']).points
          : createdPts.points
      ),
    },
    {
      key: 'commented',
      label: 'Comments',
      count: work.commented,
      scoredCount: commentPts.count,
      points: commentPts.points,
      polarity: polarityOf(commentPts.points),
    },
    {
      key: 'completed',
      label: 'Tasks completed',
      count: work.completed,
      scoredCount: completedPts.count,
      points: completedPts.points,
      polarity: polarityOf(completedPts.points),
      note: completedNote,
    },
    {
      key: 'approved',
      label: 'Approvals given',
      count: work.approved,
      scoredCount: approvedPts.count,
      points: approvedPts.points,
      polarity: polarityOf(approvedPts.points),
      note: approvedNote,
    },
    {
      key: 'completed_early',
      label: 'Completed early',
      count: earlyPts.count,
      scoredCount: earlyPts.count,
      points: earlyPts.points,
      polarity: polarityOf(earlyPts.points),
    },
    {
      key: 'completed_on_time',
      label: 'Completed on time',
      count: onTimePts.count,
      scoredCount: onTimePts.count,
      points: onTimePts.points,
      polarity: polarityOf(onTimePts.points),
    },
    {
      key: 'completed_late',
      label: 'Completed late',
      count: latePts.count,
      scoredCount: latePts.count,
      points: latePts.points,
      polarity: 'negative',
    },
    {
      key: 'overdue',
      label: 'Overdue penalties',
      count: overduePts.count,
      scoredCount: overduePts.count,
      points: overduePts.points,
      polarity: 'negative',
    },
    {
      key: 'fast_ack',
      label: 'Fast acknowledgements',
      count: fastAckPts.count,
      scoredCount: fastAckPts.count,
      points: fastAckPts.points,
      polarity: polarityOf(fastAckPts.points),
    },
  ];
}

function emptyReport(
  from: Date,
  to: Date,
  scope: ActivityScope,
  config: MomentumConfig
): MomentumActivityReport {
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    scope,
    userId: null,
    userName: null,
    timezone: config.timezone,
    scoringActive: config.enabled && config.engineVersion === 'v2',
    engineVersion: config.engineVersion,
    totals: {
      eventCount: 0,
      scoredEventCount: 0,
      points: 0,
      positivePoints: 0,
      negativePoints: 0,
    },
    activities: [],
    bySignalType: [],
    events: [],
    members: null,
    footnotes: [],
  };
}

/**
 * Same attribution for team and person:
 * - Signals stamped with this organizationId, OR
 * - Signals with null organizationId whose user belongs to this org
 *   (legacy rows written before org stamping).
 */
async function loadOrgAttributedSignals(input: {
  organizationId: string;
  from: Date;
  to: Date;
  userId?: string;
}): Promise<SignalRow[]> {
  const orgUsers = await prisma.user.findMany({
    where: { organizationId: input.organizationId },
    select: { id: true },
  });
  const orgUserIds = orgUsers.map((u) => u.id);
  if (orgUserIds.length === 0) return [];

  // Same rules for team and person so drill-down net matches the team row.
  // 1) Org-stamped signals (optionally for one user)
  // 2) Legacy null-org signals only when the user belongs to this org
  const stampedClause = input.userId
    ? { organizationId: input.organizationId, userId: input.userId }
    : { organizationId: input.organizationId, userId: { in: orgUserIds } };

  const nullOrgClause =
    input.userId && !orgUserIds.includes(input.userId)
      ? null
      : input.userId
        ? { organizationId: null as string | null, userId: input.userId }
        : { organizationId: null as string | null, userId: { in: orgUserIds } };

  return prisma.momentumSignal.findMany({
    where: {
      createdAt: { gte: input.from, lte: input.to },
      OR: nullOrgClause ? [stampedClause, nullOrgClause] : [stampedClause],
    },
    orderBy: { createdAt: 'desc' },
    take: input.userId ? 2000 : 8000,
    select: {
      id: true,
      userId: true,
      signalType: true,
      weight: true,
      createdAt: true,
      sourceType: true,
      sourceId: true,
      organizationId: true,
    },
  });
}

function buildBySignalType(
  byType: Map<string, { count: number; points: number }>,
  scoringActive: boolean
): SignalTypeRow[] {
  return Array.from(byType.entries())
    .map(([signalType, v]) => ({
      signalType,
      label: labelFor(signalType),
      count: v.count,
      points: Math.round(v.points),
      legacyExcluded: scoringActive && V2_SCORE_EXCLUDED_TYPES.has(signalType),
    }))
    .sort((a, b) => Math.abs(b.points) - Math.abs(a.points));
}

function buildFootnotes(
  scoringActive: boolean,
  activities: ActivityRow[],
  bySignalType: SignalTypeRow[]
): string[] {
  const notes: string[] = [];
  const completed = activities.find((a) => a.key === 'completed');
  if (completed?.note) notes.push(completed.note);
  const approved = activities.find((a) => a.key === 'approved');
  if (approved?.note) notes.push(approved.note);
  if (scoringActive) {
    const excluded = bySignalType.filter((r) => r.legacyExcluded && r.count > 0);
    if (excluded.length > 0) {
      const pts = excluded.reduce((s, r) => s + r.points, 0);
      notes.push(
        `Legacy volume signals (resubmit / forward / raw create) are listed below but excluded from the net score under v2 (${formatPts(pts)} not counted).`
      );
    }
  } else {
    notes.push(
      'Momentum engine is legacy or disabled. Completion signals usually credit the final approver; enable v2 to score the assignee at approval.'
    );
  }
  return notes;
}

function formatPts(n: number): string {
  return n > 0 ? `+${n}` : String(n);
}

export async function buildMomentumActivityReport(input: {
  requesterUserId: string;
  organizationId: string;
  scope: ActivityScope;
  targetUserId?: string | null;
  from?: string;
  to?: string;
  isAdmin: boolean;
}): Promise<MomentumActivityReport> {
  const { from, to } = parseRange(input.from, input.to);
  const config = await getMomentumConfig(input.organizationId);
  const scoringActive = config.enabled === true && config.engineVersion === 'v2';

  let subjectUserId = input.requesterUserId;
  let scope: ActivityScope = input.scope;

  if (scope === 'user') {
    if (!input.isAdmin) {
      throw Object.assign(new Error('Only administrators can view another user'), {
        status: 403,
      });
    }
    if (!input.targetUserId) {
      throw Object.assign(new Error('userId is required for scope=user'), { status: 400 });
    }
    subjectUserId = input.targetUserId;
  } else if (scope === 'org') {
    if (!input.isAdmin) {
      throw Object.assign(new Error('Only administrators can view org activity'), {
        status: 403,
      });
    }
  } else {
    scope = 'me';
    subjectUserId = input.requesterUserId;
  }

  if (!prisma.momentumSignal) {
    return emptyReport(from, to, scope, config);
  }

  if (scope === 'org') {
    const signals = await loadOrgAttributedSignals({
      organizationId: input.organizationId,
      from,
      to,
    });
    const agg = aggregateSignals(signals, scoringActive);

    const userIds = Array.from(new Set(signals.map((s) => s.userId)));
    // Also include org users with work but no signals so the table is complete? Skip for perf.
    const users = await prisma.user.findMany({
      where: { id: { in: userIds }, organizationId: input.organizationId },
      select: { id: true, name: true, email: true },
    });
    const userMap = new Map(users.map((u) => [u.id, u]));

    const members: MemberActivityRow[] = [];
    for (const uid of userIds) {
      const userSignals = signals.filter((s) => s.userId === uid);
      const uAgg = aggregateSignals(userSignals, scoringActive);
      const work = await loadWorkCounts(uid, from, to);
      const scoredCompleted = pointsForTypes(
        uAgg.byType,
        ['task_completed', 'first_pass']
      ).count;
      const u = userMap.get(uid);
      members.push({
        userId: uid,
        name: u?.name || 'Unknown',
        email: u?.email || '',
        counts: {
          created: work.created,
          commented: work.commented,
          completed: work.completed,
          approved: work.approved,
          scoredCompleted,
        },
        points: {
          total: uAgg.totalPoints,
          positive: uAgg.positivePoints,
          negative: uAgg.negativePoints,
        },
      });
    }
    members.sort((a, b) => b.points.total - a.points.total);

    let created = 0;
    let commented = 0;
    let completed = 0;
    let approved = 0;
    for (const m of members) {
      created += m.counts.created;
      commented += m.counts.commented;
      completed += m.counts.completed;
      approved += m.counts.approved;
    }

    const activities = buildActivityRows(
      { created, commented, completed, approved },
      agg.byType,
      scoringActive
    );
    const bySignalType = buildBySignalType(agg.byType, scoringActive);

    return {
      from: from.toISOString(),
      to: to.toISOString(),
      scope: 'org',
      userId: null,
      userName: null,
      timezone: config.timezone,
      scoringActive,
      engineVersion: config.engineVersion,
      totals: {
        eventCount: signals.length,
        scoredEventCount: agg.scoredEventCount,
        points: agg.totalPoints,
        positivePoints: agg.positivePoints,
        negativePoints: agg.negativePoints,
      },
      activities,
      bySignalType,
      events: signals.slice(0, 50).map((s) => ({
        id: s.id,
        signalType: s.signalType,
        label: labelFor(s.signalType),
        weight: s.weight ?? 1,
        createdAt: s.createdAt,
        sourceType: s.sourceType,
        sourceId: s.sourceId,
      })),
      members,
      footnotes: buildFootnotes(scoringActive, activities, bySignalType),
    };
  }

  // scope = me | user — same attribution rules as org
  const user = await prisma.user.findUnique({
    where: { id: subjectUserId },
    select: { id: true, name: true, organizationId: true },
  });
  if (!user || (user.organizationId && user.organizationId !== input.organizationId)) {
    throw Object.assign(new Error('User not found in organization'), { status: 404 });
  }

  const [signals, work] = await Promise.all([
    loadOrgAttributedSignals({
      organizationId: input.organizationId,
      from,
      to,
      userId: subjectUserId,
    }),
    loadWorkCounts(subjectUserId, from, to),
  ]);

  const agg = aggregateSignals(signals, scoringActive);
  const activities = buildActivityRows(work, agg.byType, scoringActive);
  const bySignalType = buildBySignalType(agg.byType, scoringActive);

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    scope,
    userId: subjectUserId,
    userName: user.name,
    timezone: config.timezone,
    scoringActive,
    engineVersion: config.engineVersion,
    totals: {
      eventCount: signals.length,
      scoredEventCount: agg.scoredEventCount,
      points: agg.totalPoints,
      positivePoints: agg.positivePoints,
      negativePoints: agg.negativePoints,
    },
    activities,
    bySignalType,
    events: signals.slice(0, 40).map((s) => ({
      id: s.id,
      signalType: s.signalType,
      label: labelFor(s.signalType),
      weight: s.weight ?? 1,
      createdAt: s.createdAt,
      sourceType: s.sourceType,
      sourceId: s.sourceId,
    })),
    members: null,
    footnotes: buildFootnotes(scoringActive, activities, bySignalType),
  };
}
