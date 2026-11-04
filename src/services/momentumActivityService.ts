/**
 * Execution Activity — observable counts + all points (positive and negative)
 * for a chosen date range. Used by users (scope=me) and admins (scope=org / userId).
 */

import prisma from '../database';
import { getMomentumConfig } from './momentumConfigService';

export type ActivityScope = 'me' | 'org' | 'user';

export type ActivityRow = {
  key: string;
  label: string;
  /** Work events counted in the period (from tasks/comments/approvals or signals). */
  count: number;
  /** Sum of MomentumSignal.weight in the period (can be negative). */
  points: number;
  polarity: 'positive' | 'negative' | 'mixed' | 'neutral';
};

export type SignalTypeRow = {
  signalType: string;
  label: string;
  count: number;
  points: number;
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
  totals: {
    eventCount: number;
    points: number;
    positivePoints: number;
    negativePoints: number;
  };
  /** High-level observable activities with counts + points. */
  activities: ActivityRow[];
  /** Full bifurcation by signal type (includes every point key that fired). */
  bySignalType: SignalTypeRow[];
  events: ActivityEvent[];
  /** Present for scope=org when team visibility is enabled. */
  members: MemberActivityRow[] | null;
};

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
  // Cap range at 366 days to keep queries bounded.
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
};

function aggregateSignals(signals: SignalRow[]) {
  let positivePoints = 0;
  let negativePoints = 0;
  const byType = new Map<string, { count: number; points: number }>();

  for (const s of signals) {
    const w = s.weight ?? 1;
    if (w >= 0) positivePoints += w;
    else negativePoints += w;
    const cur = byType.get(s.signalType) ?? { count: 0, points: 0 };
    cur.count += 1;
    cur.points += w;
    byType.set(s.signalType, cur);
  }

  return {
    positivePoints: Math.round(positivePoints),
    negativePoints: Math.round(negativePoints),
    totalPoints: Math.round(positivePoints + negativePoints),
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
  byType: Map<string, { count: number; points: number }>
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

  const rows: ActivityRow[] = [
    {
      key: 'created',
      label: 'Tasks created',
      count: work.created,
      points: createdPts.points,
      polarity: polarityOf(createdPts.points),
    },
    {
      key: 'commented',
      label: 'Comments',
      count: work.commented,
      points: commentPts.points,
      polarity: polarityOf(commentPts.points),
    },
    {
      key: 'completed',
      label: 'Tasks completed',
      count: work.completed,
      points: completedPts.points,
      polarity: polarityOf(completedPts.points),
    },
    {
      key: 'approved',
      label: 'Approvals given',
      count: work.approved,
      points: approvedPts.points,
      polarity: polarityOf(approvedPts.points),
    },
    {
      key: 'completed_early',
      label: 'Completed early',
      count: earlyPts.count,
      points: earlyPts.points,
      polarity: polarityOf(earlyPts.points),
    },
    {
      key: 'completed_on_time',
      label: 'Completed on time',
      count: onTimePts.count,
      points: onTimePts.points,
      polarity: polarityOf(onTimePts.points),
    },
    {
      key: 'completed_late',
      label: 'Completed late',
      count: latePts.count,
      points: latePts.points,
      polarity: 'negative',
    },
    {
      key: 'overdue',
      label: 'Overdue penalties',
      count: overduePts.count,
      points: overduePts.points,
      polarity: 'negative',
    },
    {
      key: 'fast_ack',
      label: 'Fast acknowledgements',
      count: fastAckPts.count,
      points: fastAckPts.points,
      polarity: polarityOf(fastAckPts.points),
    },
  ];

  return rows;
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

  let subjectUserId = input.requesterUserId;
  let scope: ActivityScope = input.scope;

  if (scope === 'user') {
    // Admins may always drill into a person. Non-admins cannot.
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
    // Management can always observe org activity. Team visibility is for future peer views.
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
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      scope,
      userId: scope === 'org' ? null : subjectUserId,
      userName: null,
      timezone: config.timezone,
      totals: { eventCount: 0, points: 0, positivePoints: 0, negativePoints: 0 },
      activities: [],
      bySignalType: [],
      events: [],
      members: null,
    };
  }

  if (scope === 'org') {
    const signals = await prisma.momentumSignal.findMany({
      where: {
        organizationId: input.organizationId,
        createdAt: { gte: from, lte: to },
      },
      orderBy: { createdAt: 'desc' },
      take: 5000,
      select: {
        id: true,
        userId: true,
        signalType: true,
        weight: true,
        createdAt: true,
        sourceType: true,
        sourceId: true,
      },
    });

    const agg = aggregateSignals(signals);
    const userIds = Array.from(new Set(signals.map((s) => s.userId)));
    const users = await prisma.user.findMany({
      where: { id: { in: userIds }, organizationId: input.organizationId },
      select: { id: true, name: true, email: true },
    });
    const userMap = new Map(users.map((u) => [u.id, u]));

    const members: MemberActivityRow[] = [];
    for (const uid of userIds) {
      const userSignals = signals.filter((s) => s.userId === uid);
      const uAgg = aggregateSignals(userSignals);
      const work = await loadWorkCounts(uid, from, to);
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
        },
        points: {
          total: uAgg.totalPoints,
          positive: uAgg.positivePoints,
          negative: uAgg.negativePoints,
        },
      });
    }
    members.sort((a, b) => b.points.total - a.points.total);

    // Org-level activity rows: sum work counts across members + signal points.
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

    return {
      from: from.toISOString(),
      to: to.toISOString(),
      scope: 'org',
      userId: null,
      userName: null,
      timezone: config.timezone,
      totals: {
        eventCount: signals.length,
        points: agg.totalPoints,
        positivePoints: agg.positivePoints,
        negativePoints: agg.negativePoints,
      },
      activities: buildActivityRows(
        { created, commented, completed, approved },
        agg.byType
      ),
      bySignalType: Array.from(agg.byType.entries())
        .map(([signalType, v]) => ({
          signalType,
          label: labelFor(signalType),
          count: v.count,
          points: Math.round(v.points),
        }))
        .sort((a, b) => Math.abs(b.points) - Math.abs(a.points)),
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
    };
  }

  // scope = me | user
  const [user, signals, work] = await Promise.all([
    prisma.user.findUnique({
      where: { id: subjectUserId },
      select: { id: true, name: true, organizationId: true },
    }),
    prisma.momentumSignal.findMany({
      where: {
        userId: subjectUserId,
        createdAt: { gte: from, lte: to },
        OR: [
          { organizationId: input.organizationId },
          { organizationId: null },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 2000,
      select: {
        id: true,
        userId: true,
        signalType: true,
        weight: true,
        createdAt: true,
        sourceType: true,
        sourceId: true,
      },
    }),
    loadWorkCounts(subjectUserId, from, to),
  ]);

  if (!user || (user.organizationId && user.organizationId !== input.organizationId)) {
    throw Object.assign(new Error('User not found in organization'), { status: 404 });
  }

  const agg = aggregateSignals(signals);

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    scope,
    userId: subjectUserId,
    userName: user.name,
    timezone: config.timezone,
    totals: {
      eventCount: signals.length,
      points: agg.totalPoints,
      positivePoints: agg.positivePoints,
      negativePoints: agg.negativePoints,
    },
    activities: buildActivityRows(work, agg.byType),
    bySignalType: Array.from(agg.byType.entries())
      .map(([signalType, v]) => ({
        signalType,
        label: labelFor(signalType),
        count: v.count,
        points: Math.round(v.points),
      }))
      .sort((a, b) => Math.abs(b.points) - Math.abs(a.points)),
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
  };
}
