import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { subDays, startOfDay, endOfDay, differenceInHours } from 'date-fns';

const CACHE_TTL = 60 * 1000;
const cache = new Map<string, { data: any; timestamp: number }>();
const getCached = (key: string) => {
  const c = cache.get(key);
  if (c && Date.now() - c.timestamp < CACHE_TTL) return c.data;
  return null;
};
const setCached = (key: string, data: any) => cache.set(key, { data, timestamp: Date.now() });

/**
 * GET /api/my-rhythm/dashboard
 * Returns all data for the Personal Rhythm dashboard in a single call.
 */
export const getMyRhythmDashboard = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const cacheKey = `my-rhythm-${userId}`;
    const cached = getCached(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const now = new Date();
    const thirtyDaysAgo = startOfDay(subDays(now, 30));
    const sevenDaysAgo = startOfDay(subDays(now, 7));
    const todayStart = startOfDay(now);
    const todayEnd = endOfDay(now);

    const userTaskFilter = {
      OR: [{ assigneeId: userId }, { creatorId: userId }],
    };

    // ── Snapshots (30 days) ──────────────────────────────────
    const snapshots: any[] = await (prisma as any).personalExecutionSnapshot.findMany({
      where: { userId, snapshotDate: { gte: thirtyDaysAgo } },
      orderBy: { snapshotDate: 'asc' },
    });

    const dates: string[] = [];
    for (let i = 29; i >= 0; i--) {
      dates.push(startOfDay(subDays(now, i)).toISOString().split('T')[0]);
    }

    const snapMap = new Map<string, any>(snapshots.map((s: any) => [s.snapshotDate.toISOString().split('T')[0], s]));

    // ── Live metrics for today ──────────────────────────────
    const [
      todayCreated,
      todayCompleted,
      liveOpen,
      liveLoopsOpen,
      todayApprovals,
      todaySignals,
    ] = await Promise.all([
      prisma.task.count({
        where: { creatorId: userId, createdAt: { gte: todayStart, lte: todayEnd } },
      }),
      prisma.task.count({
        where: { ...userTaskFilter, status: { in: ['completed', 'approved'] }, updatedAt: { gte: todayStart, lte: todayEnd } },
      }),
      prisma.task.count({
        where: { ...userTaskFilter, status: { notIn: ['completed', 'approved', 'rejected'] } },
      }),
      prisma.task.count({
        where: { ...userTaskFilter, status: { notIn: ['completed', 'approved', 'rejected'] } },
      }),
      prisma.taskApprover.count({
        where: { approverUserId: userId, status: 'approved', actionAt: { gte: todayStart, lte: todayEnd } },
      }),
      prisma.momentumSignal ? prisma.momentumSignal.count({
        where: { userId, createdAt: { gte: todayStart, lte: todayEnd } },
      }) : Promise.resolve(0),
    ]);

    // ── 1. Velocity (tasks completed per day, 30d) ──────────
    const dailyCompleted = dates.map(d => snapMap.get(d)?.tasksCompleted ?? 0);

    // 7-day rolling average
    const velocityRolling: number[] = [];
    for (let i = 0; i < dailyCompleted.length; i++) {
      const start = Math.max(0, i - 6);
      const window = dailyCompleted.slice(start, i + 1);
      velocityRolling.push(Math.round((window.reduce((a, b) => a + b, 0) / window.length) * 10) / 10);
    }

    // ── 2. Response Cadence (avg response hours, 30d) ───────
    const responseCadence = dates.map(d => {
      const s = snapMap.get(d);
      return s?.avgResponseHours ?? null;
    });

    // Rolling 7-day average for cadence
    const cadenceRolling: number[] = [];
    for (let i = 0; i < responseCadence.length; i++) {
      const start = Math.max(0, i - 6);
      const window = responseCadence.slice(start, i + 1).filter((v): v is number => v !== null);
      cadenceRolling.push(window.length > 0 ? Math.round((window.reduce((a, b) => a + b, 0) / window.length) * 10) / 10 : 0);
    }

    // ── 3. Momentum Trend (score per day, 30d) ──────────────
    const momentumTrend = dates.map(d => snapMap.get(d)?.momentumScore ?? 0);

    // ── 4. Signal Composition (30-day aggregate by type) ────
    let signalComposition: Record<string, number> = {};
    if (prisma.momentumSignal) {
      const signals = await prisma.momentumSignal.findMany({
        where: { userId, createdAt: { gte: thirtyDaysAgo } },
        select: { signalType: true, weight: true },
      });
      for (const sig of signals) {
        signalComposition[sig.signalType] = (signalComposition[sig.signalType] || 0) + (sig.weight || 1);
      }
    }

    // ── 5. Consistency (active days in last 30) ─────────────
    const activeDays = dates.filter(d => {
      const s = snapMap.get(d);
      if (!s) return false;
      return (s.tasksCreated + s.tasksCompleted + s.signalsGenerated + s.approvalsGiven) > 0;
    }).length;

    // Day-by-day activity flag for mini heatmap
    const activityMap = dates.map(d => {
      const s = snapMap.get(d);
      const active = s ? (s.tasksCreated + s.tasksCompleted + s.signalsGenerated + s.approvalsGiven) > 0 : false;
      return { date: d, active };
    });

    // ── 6. Backlog Trend (open tasks per day, 30d) ──────────
    const backlogTrend = dates.map(d => snapMap.get(d)?.tasksOpen ?? null);

    // ── 7. Loop Closure Rate (30-day) ───────────────────────
    const totalCreated30 = await prisma.task.count({
      where: { creatorId: userId, createdAt: { gte: thirtyDaysAgo } },
    });
    const totalResolved30 = await prisma.task.count({
      where: {
        ...userTaskFilter,
        status: { in: ['completed', 'approved'] },
        updatedAt: { gte: thirtyDaysAgo },
      },
    });
    const loopClosureRate = totalCreated30 > 0
      ? Math.round((totalResolved30 / totalCreated30) * 100)
      : 0;

    // ── 8. Incoming Load (tasks assigned to user, 7d vs 30d avg) ──
    const incomingThisWeek = await prisma.task.count({
      where: { assigneeId: userId, createdAt: { gte: sevenDaysAgo } },
    });
    const incoming30 = await prisma.task.count({
      where: { assigneeId: userId, createdAt: { gte: thirtyDaysAgo } },
    });
    const avgWeeklyIncoming = Math.round((incoming30 / 4.3) * 10) / 10;

    // ── 9. Reflection ───────────────────────────────────────
    // Compute deltas for this week vs 30-day average
    const weekSnapshots = snapshots.filter((s: any) => s.snapshotDate >= sevenDaysAgo);
    const weekCompleted = weekSnapshots.reduce((s: number, snap: any) => s + snap.tasksCompleted, 0);
    const weekLoopsClosed = weekSnapshots.reduce((s: number, snap: any) => s + snap.loopsClosed, 0);

    const avg30Completed = snapshots.length > 0
      ? snapshots.reduce((s: number, snap: any) => s + snap.tasksCompleted, 0) / (snapshots.length / 7)
      : 0;

    const completionDelta = avg30Completed > 0
      ? Math.round(((weekCompleted - avg30Completed) / avg30Completed) * 100)
      : 0;

    // Cadence trend direction
    const recentCadence = cadenceRolling.slice(-7);
    const olderCadence = cadenceRolling.slice(-14, -7);
    const avgRecent = recentCadence.length > 0 ? recentCadence.reduce((a, b) => a + b, 0) / recentCadence.length : 0;
    const avgOlder = olderCadence.length > 0 ? olderCadence.reduce((a, b) => a + b, 0) / olderCadence.length : 0;
    let cadenceDirection: 'improving' | 'stable' | 'slowing' = 'stable';
    if (avgOlder > 0) {
      const diff = ((avgRecent - avgOlder) / avgOlder) * 100;
      if (diff < -10) cadenceDirection = 'improving'; // lower response time = better
      else if (diff > 10) cadenceDirection = 'slowing';
    }

    // Backlog direction
    const recentBacklog = backlogTrend.slice(-7).filter((v): v is number => v !== null);
    const olderBacklog = backlogTrend.slice(-14, -7).filter((v): v is number => v !== null);
    const avgRecentBacklog = recentBacklog.length > 0 ? recentBacklog.reduce((a, b) => a + b, 0) / recentBacklog.length : 0;
    const avgOlderBacklog = olderBacklog.length > 0 ? olderBacklog.reduce((a, b) => a + b, 0) / olderBacklog.length : 0;
    let backlogDirection: 'clearing' | 'stable' | 'accumulating' = 'stable';
    if (avgOlderBacklog > 0) {
      const diff = ((avgRecentBacklog - avgOlderBacklog) / avgOlderBacklog) * 100;
      if (diff < -10) backlogDirection = 'clearing';
      else if (diff > 10) backlogDirection = 'accumulating';
    }

    const reflection = {
      weekLoopsClosed,
      completionDeltaPct: completionDelta,
      cadenceDirection,
      backlogDirection,
      incomingLoad: {
        thisWeek: incomingThisWeek,
        weeklyAvg: avgWeeklyIncoming,
      },
    };

    // ── Badges (latest 5) ───────────────────────────────────
    let badges: Array<{ badgeKey: string; badgeName: string; earnedAt: string }> = [];
    if (prisma.momentumBadge) {
      const raw = await prisma.momentumBadge.findMany({
        where: { userId },
        orderBy: { earnedAt: 'desc' },
        take: 5,
      });
      badges = raw.map(b => ({
        badgeKey: b.badgeKey,
        badgeName: b.badgeName,
        earnedAt: b.earnedAt.toISOString(),
      }));
    }

    const result = {
      dates,
      reflection,
      velocity: {
        daily: dailyCompleted,
        rolling7d: velocityRolling,
      },
      cadence: {
        daily: responseCadence,
        rolling7d: cadenceRolling,
      },
      momentumTrend,
      signalComposition,
      consistency: {
        activeDays,
        totalDays: 30,
        activityMap,
      },
      backlogTrend,
      loopClosureRate,
      badges,
      live: {
        todayCreated,
        todayCompleted,
        openTasks: liveOpen,
        todayApprovals,
        todaySignals,
      },
      dataAsOf: now.toISOString(),
    };

    setCached(cacheKey, result);
    res.json(result);
  } catch (error: any) {
    console.error('[MyRhythm] Dashboard error:', error);
    res.status(500).json({ error: 'Failed to fetch rhythm dashboard' });
  }
};
