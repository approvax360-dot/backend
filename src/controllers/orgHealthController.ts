import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { getUserOrganizationId } from '../utils/organizationFilter';
import { subDays, startOfDay, endOfDay, differenceInHours } from 'date-fns';

const CACHE_TTL = 60 * 1000;
const cache = new Map<string, { data: any; timestamp: number }>();

const getCached = (key: string) => {
  const cached = cache.get(key);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) return cached.data;
  return null;
};
const setCached = (key: string, data: any) => {
  cache.set(key, { data, timestamp: Date.now() });
};

/**
 * Compute OMI (Organizational Momentum Index) 0-100
 * Composite: CompletionRatio, ApprovalVelocity, CongestionInverse, LoopIntegrity
 */
function computeOMI(metrics: {
  completionRatio: number;
  avgApprovalHours: number;
  congestionScore: number; // 0=good, 100=bad
  loopIntegrity: number;
}): number {
  const approvalScore = Math.max(0, 100 - metrics.avgApprovalHours); // Lower hours = better
  const congestionInverse = Math.max(0, 100 - metrics.congestionScore);
  const omi =
    metrics.completionRatio * 0.3 +
    (approvalScore / 100) * 100 * 0.25 +
    (congestionInverse / 100) * 100 * 0.25 +
    metrics.loopIntegrity * 0.2;
  return Math.round(Math.min(100, Math.max(0, omi)));
}

/**
 * GET /api/executive/org-health-summary
 * Momentum Field — Executive KPI Strip + OMI
 */
export const getOrgHealthSummary = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = getUserOrganizationId(req);
    if (!orgId) {
      res.status(400).json({ error: 'Organization context required' });
      return;
    }

    const cacheKey = `org-health-summary-${orgId}`;
    const cached = getCached(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const now = new Date();
    const thirtyDaysAgo = startOfDay(subDays(now, 30));
    const weekStart = startOfDay(subDays(now, 7));
    const weekEnd = endOfDay(now);

    const orgUserIds = await prisma.user.findMany({
      where: { organizationId: orgId },
      select: { id: true },
    }).then(u => u.map(x => x.id));

    const taskFilter = {
      OR: [
        { creatorId: { in: orgUserIds } },
        { assigneeId: { in: orgUserIds } },
      ],
    };

    // Snapshot data for 30-day trends
    const snapshots = await (prisma as any).dailyExecutionSnapshot.findMany({
      where: {
        scope: 'org',
        scopeId: orgId,
        snapshotDate: { gte: thirtyDaysAgo },
      },
      orderBy: { snapshotDate: 'asc' },
    });

    // Live metrics for current values (30-day rolling)
    const [created30, completed30, approved30, overdueNow, openNow, resubNow] = await Promise.all([
      prisma.task.count({
        where: { ...taskFilter, createdAt: { gte: thirtyDaysAgo } },
      }),
      prisma.task.count({
        where: {
          ...taskFilter,
          status: { in: ['completed', 'approved'] },
          updatedAt: { gte: thirtyDaysAgo },
        },
      }),
      prisma.task.count({
        where: {
          ...taskFilter,
          status: 'approved',
          updatedAt: { gte: thirtyDaysAgo },
        },
      }),
      prisma.task.count({
        where: {
          ...taskFilter,
          status: { notIn: ['completed', 'approved', 'rejected'] },
          dueDate: { not: null, lt: now },
        },
      }),
      prisma.task.count({
        where: {
          ...taskFilter,
          status: { notIn: ['completed', 'approved', 'rejected'] },
        },
      }),
      prisma.task.count({
        where: {
          ...taskFilter,
          requiresResubmission: true,
          status: { in: ['changes_requested', 'rejected'] },
        },
      }),
    ]);

    const createdWeek = await prisma.task.count({
      where: { ...taskFilter, createdAt: { gte: weekStart, lte: weekEnd } },
    });
    const completedWeek = await prisma.task.count({
      where: {
        ...taskFilter,
        status: { in: ['completed', 'approved'] },
        updatedAt: { gte: weekStart, lte: weekEnd },
      },
    });

    const approvals = await prisma.taskApprover.findMany({
      where: {
        status: 'approved',
        actionAt: { gte: thirtyDaysAgo },
        task: taskFilter,
      },
      include: { task: { select: { createdAt: true } } },
    });
    const validApprovals = approvals.filter(a => a.actionAt && a.task.createdAt);
    const avgApprovalHours = validApprovals.length > 0
      ? validApprovals.reduce((s, a) => s + (a.actionAt!.getTime() - a.task.createdAt.getTime()) / (1000 * 60 * 60), 0) / validApprovals.length
      : 0;

    const completionRatio = created30 > 0 ? Math.round((completed30 / created30) * 1000) / 10 : 0;
    const netBacklogDelta = createdWeek - completedWeek;
    const loopIntegrity = created30 > 0 ? Math.round((approved30 / created30) * 1000) / 10 : 0;
    const congestionScore = openNow > 0 ? Math.min(100, Math.round((overdueNow / openNow) * 100)) : 0;

    const omi = computeOMI({
      completionRatio,
      avgApprovalHours,
      congestionScore,
      loopIntegrity,
    });

    // Build 30-day trend arrays from snapshots or pad with current
    const last30Dates: string[] = [];
    for (let i = 29; i >= 0; i--) {
      last30Dates.push(startOfDay(subDays(now, i)).toISOString().split('T')[0]);
    }

    const completionTrend = last30Dates.map(d => {
      const snap = snapshots.find((s: any) => s.snapshotDate.toISOString().split('T')[0] === d);
      if (!snap || (snap.tasksCreated || 0) === 0) return 0;
      return Math.round(((snap.tasksCompleted || 0) / (snap.tasksCreated || 1)) * 1000) / 10;
    });

    const approvalTrend = last30Dates.map(d => {
      const snap = snapshots.find((s: any) => s.snapshotDate.toISOString().split('T')[0] === d);
      return snap?.avgApprovalHours ?? 0;
    });

    const backlogTrend = last30Dates.map(d => {
      const snap = snapshots.find((s: any) => s.snapshotDate.toISOString().split('T')[0] === d);
      return (snap?.tasksCreated || 0) - (snap?.tasksCompleted || 0);
    });

    const loopTrend = last30Dates.map(d => {
      const snap = snapshots.find((s: any) => s.snapshotDate.toISOString().split('T')[0] === d);
      if (!snap || (snap.tasksCreated || 0) === 0) return 0;
      return Math.round(((snap.tasksApproved || 0) / (snap.tasksCreated || 1)) * 1000) / 10;
    });

    const omiTrend = last30Dates.map((d, i) => {
      const snap = snapshots.find((s: any) => s.snapshotDate.toISOString().split('T')[0] === d);
      if (!snap) return i === last30Dates.length - 1 ? omi : null;
      const cr = (snap.tasksCreated || 0) > 0 ? ((snap.tasksCompleted || 0) / (snap.tasksCreated || 1)) * 100 : 0;
      const li = (snap.tasksCreated || 0) > 0 ? ((snap.tasksApproved || 0) / (snap.tasksCreated || 1)) * 100 : 0;
      const cong = (snap.openCount || 0) > 0 ? Math.min(100, ((snap.overdueCount || 0) / (snap.openCount || 1)) * 100) : 0;
      return computeOMI({ completionRatio: cr, avgApprovalHours: snap.avgApprovalHours ?? 0, congestionScore: cong, loopIntegrity: li });
    });

    const completionPctChange = completionTrend.length >= 2 && completionTrend[0] > 0
      ? Math.round(((completionRatio - completionTrend[0]) / completionTrend[0]) * 1000) / 10
      : 0;
    const approvalPctChange = approvalTrend.length >= 2 && approvalTrend[0] > 0
      ? Math.round(((avgApprovalHours - approvalTrend[0]) / approvalTrend[0]) * 1000) / 10
      : 0;
    const backlogChange = backlogTrend.length >= 2 ? netBacklogDelta - backlogTrend[0] : 0;
    const loopPctChange = loopTrend.length >= 2 && loopTrend[0] > 0
      ? Math.round(((loopIntegrity - loopTrend[0]) / loopTrend[0]) * 1000) / 10
      : 0;
    const omiChange = omiTrend.filter(Boolean).length >= 2 ? omi - (omiTrend[0] ?? omi) : 0;

    const result = {
      omi: {
        value: omi,
        trend: omiTrend,
        change: omiChange,
        label: 'Organizational Momentum Index',
      },
      completionRatio: {
        value: completionRatio,
        unit: '%',
        trend: completionTrend,
        change: completionPctChange,
        label: 'Completion Ratio',
      },
      avgApprovalTime: {
        value: Math.round(avgApprovalHours * 10) / 10,
        unit: 'h',
        trend: approvalTrend,
        change: approvalPctChange,
        label: 'Avg Approval Time',
      },
      netBacklogDelta: {
        value: netBacklogDelta,
        unit: '',
        trend: backlogTrend,
        change: backlogChange,
        label: 'Net Backlog Delta',
      },
      loopIntegrity: {
        value: loopIntegrity,
        unit: '%',
        trend: loopTrend,
        change: loopPctChange,
        label: 'Loop Integrity',
      },
      dataAsOf: now.toISOString(),
      periodDays: 30,
    };

    setCached(cacheKey, result);
    res.json(result);
  } catch (error: any) {
    console.error('[OrgHealth] Summary error:', error);
    res.status(500).json({ error: 'Failed to fetch org health summary' });
  }
};

/**
 * GET /api/executive/execution-flow?scope=org|department&departmentId=xxx&period=30
 * Momentum Field — Execution Flow Panel: creation vs completion + backlog movement
 */
export const getExecutionFlow = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = getUserOrganizationId(req);
    if (!orgId) {
      res.status(400).json({ error: 'Organization context required' });
      return;
    }

    const scope = (req.query.scope as string) || 'org';
    const departmentId = scope === 'department' ? (req.query.departmentId as string) : null;
    const period = Math.min(90, Math.max(7, parseInt((req.query.period as string) || '30', 10)));

    const cacheKey = `execution-flow-${orgId}-${scope}-${departmentId || 'org'}-${period}`;
    const cached = getCached(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const now = new Date();
    const periodStart = startOfDay(subDays(now, period));

    const orgUserIds = await prisma.user
      .findMany({ where: { organizationId: orgId }, select: { id: true } })
      .then((u) => u.map((x) => x.id));

    const taskFilterBase: any = {
      OR: [
        { creatorId: { in: orgUserIds } },
        { assigneeId: { in: orgUserIds } },
      ],
    };
    if (departmentId) {
      taskFilterBase.departmentId = departmentId;
    }

    const scopeId = scope === 'department' && departmentId ? departmentId : orgId;
    const snapshots: any[] = await (prisma as any).dailyExecutionSnapshot.findMany({
      where: {
        scope: scope === 'department' ? 'department' : 'org',
        scopeId,
        snapshotDate: { gte: periodStart },
      },
      orderBy: { snapshotDate: 'asc' },
    });

    const dates: string[] = [];
    for (let i = period - 1; i >= 0; i--) {
      dates.push(startOfDay(subDays(now, i)).toISOString().split('T')[0]);
    }

    const dailyCreation = dates.map((d) => {
      const s = snapshots.find((x) => x.snapshotDate.toISOString().split('T')[0] === d);
      return s?.tasksCreated ?? 0;
    });
    const dailyCompletion = dates.map((d) => {
      const s = snapshots.find((x) => x.snapshotDate.toISOString().split('T')[0] === d);
      return s?.tasksCompleted ?? 0;
    });
    const completionRatioOverlay = dates.map((d, i) => {
      const created = dailyCreation[i] || 0;
      const completed = dailyCompletion[i] || 0;
      return created > 0 ? Math.round((completed / created) * 1000) / 10 : 0;
    });

    const weeksInPeriod = Math.ceil(period / 7);
    const weeklyBacklog: Array<{ weekLabel: string; delta: number }> = [];
    for (let w = 0; w < weeksInPeriod; w++) {
      const weekStartIdx = w * 7;
      const weekEndIdx = Math.min((w + 1) * 7, period);
      let created = 0;
      let completed = 0;
      for (let i = weekStartIdx; i < weekEndIdx && i < dates.length; i++) {
        created += dailyCreation[i];
        completed += dailyCompletion[i];
      }
      const delta = created - completed;
      const label =
        weekEndIdx <= dates.length
          ? dates[weekStartIdx] + ' – ' + (dates[weekEndIdx - 1] || dates[dates.length - 1])
          : `Week ${w + 1}`;
      weeklyBacklog.push({ weekLabel: label, delta });
    }

    const result = {
      scope,
      period,
      dates,
      dailyCreation,
      dailyCompletion,
      completionRatioOverlay,
      weeklyBacklog,
      dataAsOf: now.toISOString(),
    };

    setCached(cacheKey, result);
    res.json(result);
  } catch (error: any) {
    console.error('[OrgHealth] Execution flow error:', error);
    res.status(500).json({ error: 'Failed to fetch execution flow' });
  }
};

/**
 * GET /api/executive/decision-velocity?scope=org|department&departmentId=xxx&period=30
 * Momentum Field — Decision Velocity: approval turnaround + depth distribution
 */
export const getDecisionVelocity = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = getUserOrganizationId(req);
    if (!orgId) {
      res.status(400).json({ error: 'Organization context required' });
      return;
    }

    const scope = (req.query.scope as string) || 'org';
    const departmentId = scope === 'department' ? (req.query.departmentId as string) : null;
    const period = Math.min(90, Math.max(7, parseInt((req.query.period as string) || '30', 10)));

    const cacheKey = `decision-velocity-${orgId}-${scope}-${departmentId || 'org'}-${period}`;
    const cached = getCached(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const now = new Date();
    const periodStart = startOfDay(subDays(now, period));

    const orgUserIds = await prisma.user
      .findMany({ where: { organizationId: orgId }, select: { id: true } })
      .then((u) => u.map((x) => x.id));

    const taskFilterBase: any = {
      OR: [
        { creatorId: { in: orgUserIds } },
        { assigneeId: { in: orgUserIds } },
      ],
    };
    if (departmentId) {
      taskFilterBase.departmentId = departmentId;
    }

    const scopeId = scope === 'department' && departmentId ? departmentId : orgId;
    const snapshots: any[] = await (prisma as any).dailyExecutionSnapshot.findMany({
      where: {
        scope: scope === 'department' ? 'department' : 'org',
        scopeId,
        snapshotDate: { gte: periodStart },
      },
      orderBy: { snapshotDate: 'asc' },
    });

    const dates: string[] = [];
    for (let i = period - 1; i >= 0; i--) {
      dates.push(startOfDay(subDays(now, i)).toISOString().split('T')[0]);
    }

    const rawApprovalHours = dates.map((d) => {
      const s = snapshots.find((x) => x.snapshotDate.toISOString().split('T')[0] === d);
      return s?.avgApprovalHours ?? null;
    });

    const applyRollingAverage = (arr: (number | null)[], window = 7) => {
      const out: number[] = [];
      for (let i = 0; i < arr.length; i++) {
        const start = Math.max(0, i - window + 1);
        const slice = arr.slice(start, i + 1).filter((v): v is number => v != null);
        out.push(slice.length > 0 ? slice.reduce((a, b) => a + b, 0) / slice.length : 0);
      }
      return out;
    };
    const approvalTurnaroundTrend = applyRollingAverage(rawApprovalHours, 7);

    const approversPerTask = await prisma.taskApprover.groupBy({
      by: ['taskId'],
      _count: { id: true },
      where: { task: taskFilterBase },
    });

    const depth1 = approversPerTask.filter((g) => g._count.id === 1).length;
    const depth2 = approversPerTask.filter((g) => g._count.id === 2).length;
    const depth3Plus = approversPerTask.filter((g) => g._count.id >= 3).length;

    const result = {
      scope,
      period,
      dates,
      approvalTurnaroundTrend,
      approvalDepthDistribution: [
        { label: '1 approval', count: depth1 },
        { label: '2 approvals', count: depth2 },
        { label: '3+ approvals', count: depth3Plus },
      ],
      dataAsOf: now.toISOString(),
    };

    setCached(cacheKey, result);
    res.json(result);
  } catch (error: any) {
    console.error('[OrgHealth] Decision velocity error:', error);
    res.status(500).json({ error: 'Failed to fetch decision velocity' });
  }
};

/**
 * GET /api/executive/congestion?scope=org
 * Momentum Field — Congestion Intelligence: aging heat matrix + bottleneck nodes
 */
export const getCongestion = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = getUserOrganizationId(req);
    if (!orgId) {
      res.status(400).json({ error: 'Organization context required' });
      return;
    }

    const cacheKey = `congestion-${orgId}`;
    const cached = getCached(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const now = new Date();

    const orgUserIds = await prisma.user
      .findMany({ where: { organizationId: orgId }, select: { id: true } })
      .then((u) => u.map((x) => x.id));

    const taskFilter: any = orgUserIds.length > 0
      ? {
          OR: [
            { creatorId: { in: orgUserIds } },
            { assigneeId: { in: orgUserIds } },
          ],
        }
      : {};

    const departments = await prisma.department.findMany({
      where: { organizationId: orgId, isDiscontinued: false },
      select: { id: true, name: true },
    });

    const activeStatuses = ['open', 'in_progress', 'pending_approval', 'overdue'];
    const agingMatrix: Array<{
      departmentId: string;
      departmentName: string;
      bucket0_24h: number;
      bucket24_48h: number;
      bucket3_5d: number;
      bucket5plus: number;
    }> = [];

    for (const dept of departments) {
      const tasks = await prisma.task.findMany({
        where: {
          ...taskFilter,
          departmentId: dept.id,
          status: { in: activeStatuses },
        },
        select: { id: true, createdAt: true },
      });

      let b0_24 = 0, b24_48 = 0, b3_5 = 0, b5p = 0;
      for (const t of tasks) {
        const hours = differenceInHours(now, t.createdAt);
        if (hours < 24) b0_24++;
        else if (hours < 48) b24_48++;
        else if (hours < 120) b3_5++;
        else b5p++;
      }
      agingMatrix.push({
        departmentId: dept.id,
        departmentName: dept.name,
        bucket0_24h: b0_24,
        bucket24_48h: b24_48,
        bucket3_5d: b3_5,
        bucket5plus: b5p,
      });
    }

    const pendingApprovals = await prisma.taskApprover.findMany({
      where: {
        status: 'pending',
        task: {
          status: { in: ['pending_approval', 'completed'] },
          ...taskFilter,
        },
      },
      include: {
        approver: { select: { id: true, name: true, role: true } },
        task: { select: { id: true, status: true, createdAt: true, updatedAt: true } },
      },
    });

    const byApprover = new Map<string, { hours: number[]; count: number }>();
    for (const pa of pendingApprovals) {
      const key = pa.approverUserId;
      const pendingSince = pa.task.status === 'pending_approval' ? pa.task.updatedAt : pa.task.createdAt;
      const hours = differenceInHours(now, pendingSince);
      if (!byApprover.has(key)) {
        byApprover.set(key, { hours: [], count: 0 });
      }
      const v = byApprover.get(key)!;
      v.hours.push(hours);
      v.count++;
    }

    const bottleneckNodes: Array<{
      role: string;
      approverName: string;
      avgDelayHours: number;
      agingLoadPct: number;
      dependencyWeight: number;
      riskIndicator: 'Low' | 'Moderate' | 'Elevated';
    }> = [];

    for (const [approverId, v] of byApprover.entries()) {
      const pa = pendingApprovals.find((p) => p.approverUserId === approverId);
      const avgDelay = v.hours.length > 0 ? v.hours.reduce((a, b) => a + b, 0) / v.hours.length : 0;
      const agedCount = v.hours.filter((h) => h >= 72).length;
      const agingLoadPct = v.hours.length > 0 ? Math.round((agedCount / v.hours.length) * 100) : 0;
      let risk: 'Low' | 'Moderate' | 'Elevated' = 'Low';
      const score = avgDelay * 0.3 + agingLoadPct * 0.3 + v.count * 2;
      if (score > 50) risk = 'Elevated';
      else if (score > 20) risk = 'Moderate';

      bottleneckNodes.push({
        role: pa?.approver?.role || 'User',
        approverName: pa?.approver?.name || 'Unknown',
        avgDelayHours: Math.round(avgDelay * 10) / 10,
        agingLoadPct,
        dependencyWeight: v.count,
        riskIndicator: risk,
      });
    }

    bottleneckNodes.sort((a, b) => {
      const scoreA = a.avgDelayHours * 0.3 + a.agingLoadPct * 0.3 + a.dependencyWeight * 2;
      const scoreB = b.avgDelayHours * 0.3 + b.agingLoadPct * 0.3 + b.dependencyWeight * 2;
      return scoreB - scoreA;
    });

    const result = {
      agingMatrix,
      bottleneckNodes,
      dataAsOf: now.toISOString(),
    };

    setCached(cacheKey, result);
    res.json(result);
  } catch (error: any) {
    console.error('[OrgHealth] Congestion error:', error);
    res.status(500).json({ error: 'Failed to fetch congestion data' });
  }
};
