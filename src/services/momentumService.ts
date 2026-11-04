import prisma from '../database';
import { getMomentumConfig } from './momentumConfigService';
import { formatDayKeyInTimezone } from './momentumRules';

export const MomentumSignalTypes = {
  TASK_CREATED: 'task_created',
  CLEAR_CREATION: 'clear_creation',
  TASK_COMPLETED: 'task_completed',
  COMMENT_ADDED: 'comment_added',
  FAST_ACK: 'fast_ack',
  TASK_FORWARDED: 'task_forwarded',
  TASK_RESUBMITTED: 'task_resubmitted',
  DUE_DATE_REQUESTED: 'due_date_requested',
  DUE_DATE_APPROVED: 'due_date_approved',
} as const;

export type MomentumSignalType = typeof MomentumSignalTypes[keyof typeof MomentumSignalTypes];

type RecordSignalInput = {
  userId: string;
  organizationId?: string | null;
  signalType: MomentumSignalType;
  weight?: number;
  sourceType?: string;
  sourceId?: string;
  metadata?: Record<string, unknown>;
};

const CATEGORY_TYPES = {
  delivery: new Set([
    'task_completed',
    'clear_creation',
    'first_pass',
    'task_created',
  ]),
  timeliness: new Set([
    'completed_early',
    'completed_on_time',
    'completed_late',
    'task_overdue',
  ]),
  collaboration: new Set([
    'meaningful_comment',
    'comment_added',
    'fast_ack',
  ]),
  decisions: new Set([
    'approval_within_sla',
    'due_date_approved',
    'due_date_requested',
  ]),
} as const;

export type MomentumCategoryScores = {
  delivery: number;
  timeliness: number;
  collaboration: number;
  decisions: number;
};

export type MomentumSummary = {
  windowDays: number;
  totalSignals: number;
  signalsByType: Record<string, number>;
  recentSignals: Array<{
    id: string;
    signalType: string;
    weight?: number;
    createdAt: Date;
    sourceType?: string | null;
    sourceId?: string | null;
  }>;
  badges: Array<{
    badgeKey: string;
    badgeName: string;
    earnedAt: Date;
  }>;
  /** PR C — private execution intelligence view */
  private: true;
  scoringActive: boolean;
  enabled: boolean;
  engineVersion: 'legacy' | 'v2';
  scores: {
    today: number;
    week: number;
    window: number;
  };
  categories: MomentumCategoryScores;
  trend: {
    dates: string[];
    scores: number[];
  };
  teamInsights: null | {
    enabled: true;
    orgAvgWeek: number;
    memberCount: number;
  };
};

function emptySummary(windowDays: number): MomentumSummary {
  return {
    windowDays,
    totalSignals: 0,
    signalsByType: {},
    recentSignals: [],
    badges: [],
    private: true,
    scoringActive: false,
    enabled: false,
    engineVersion: 'legacy',
    scores: { today: 0, week: 0, window: 0 },
    categories: { delivery: 0, timeliness: 0, collaboration: 0, decisions: 0 },
    trend: { dates: [], scores: [] },
    teamInsights: null,
  };
}

function sumWeights(
  signals: Array<{ weight: number | null; createdAt: Date; signalType: string }>,
  from: Date,
  dailyFloorEnabled: boolean,
  timezone: string
): number {
  if (!dailyFloorEnabled) {
    return Math.round(
      signals
        .filter((s) => s.createdAt >= from)
        .reduce((acc, s) => acc + (s.weight ?? 1), 0)
    );
  }

  // Optional org setting: floor each calendar day at 0 before summing.
  const byDay = new Map<string, number>();
  for (const s of signals) {
    if (s.createdAt < from) continue;
    const key = formatDayKeyInTimezone(s.createdAt, timezone);
    byDay.set(key, (byDay.get(key) ?? 0) + (s.weight ?? 1));
  }
  let total = 0;
  for (const v of byDay.values()) {
    total += Math.max(0, v);
  }
  return Math.round(total);
}

function categorize(
  signals: Array<{ signalType: string; weight: number | null }>
): MomentumCategoryScores {
  const out: MomentumCategoryScores = {
    delivery: 0,
    timeliness: 0,
    collaboration: 0,
    decisions: 0,
  };
  for (const s of signals) {
    const w = s.weight ?? 1;
    if (CATEGORY_TYPES.delivery.has(s.signalType)) out.delivery += w;
    else if (CATEGORY_TYPES.timeliness.has(s.signalType)) out.timeliness += w;
    else if (CATEGORY_TYPES.collaboration.has(s.signalType)) out.collaboration += w;
    else if (CATEGORY_TYPES.decisions.has(s.signalType)) out.decisions += w;
  }
  return {
    delivery: Math.round(out.delivery),
    timeliness: Math.round(out.timeliness),
    collaboration: Math.round(out.collaboration),
    decisions: Math.round(out.decisions),
  };
}

/** Legacy volume badges — used only when engine is legacy. */
const LEGACY_MOMENTUM_BADGES = {
  CLARITY_CRAFTER: { key: 'clarity_crafter', name: 'Clarity Crafter' },
  MOMENTUM_STARTER: { key: 'momentum_starter', name: 'Momentum Starter' },
  SIGNAL_SENDER: { key: 'signal_sender', name: 'Signal Sender' },
  FLOW_CATALYST: { key: 'flow_catalyst', name: 'Flow Catalyst' },
  TIME_STEWARD: { key: 'time_steward', name: 'Time Steward' },
} as const;

/** Outcome-based badges for Momentum v2 (execution intelligence). */
const V2_MOMENTUM_BADGES = {
  CONSISTENCY_CORE: { key: 'consistency_core', name: 'Consistency Core' },
  FIRST_PASS_PERFORMER: { key: 'first_pass_performer', name: 'First-Pass Performer' },
  FAST_DECIDER: { key: 'fast_decider', name: 'Fast Decider' },
  DELIVERY_CHAMPION: { key: 'delivery_champion', name: 'Delivery Champion' },
  // Blocker Breaker deferred — no reliable blocker-resolution ledger yet.
} as const;

/**
 * Legacy fire-and-forget signal writer used by existing call sites.
 * PR A does not change this path. Org-scoped atomic awards live in
 * `awardMomentumSignal` (momentumAwardService) and are not wired here until PR B.
 */
export async function recordMomentumSignal(input: RecordSignalInput): Promise<void> {
  try {
    // Check if Prisma client recognizes the model
    if (!prisma.momentumSignal) {
      console.warn('[Momentum] momentumSignal model not found in Prisma client. Run: npx prisma generate');
      return;
    }

    await prisma.momentumSignal.create({
      data: {
        userId: input.userId,
        organizationId: input.organizationId ?? null,
        signalType: input.signalType,
        weight: input.weight ?? 1,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        metadata: input.metadata ? JSON.stringify(input.metadata) : undefined,
      },
    });
  } catch (error: any) {
    // Momentum is non-blocking. Logging only.
    const errorDetails = {
      message: error.message,
      code: error.code,
      signalType: input.signalType,
      userId: input.userId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
    };

    if (error.code === 'P2021' || error.message?.includes('does not exist') || error.message?.includes('collection')) {
      console.warn('[Momentum] Failed to record signal - table does not exist:', errorDetails);
      console.warn('[Momentum] Run: npx prisma db push');
    } else if (error.code === 'P2002') {
      console.warn('[Momentum] Failed to record signal - duplicate entry (non-critical):', errorDetails);
    } else {
      console.error('[Momentum] Failed to record signal:', errorDetails);
      if (process.env.NODE_ENV === 'development') {
        console.error('[Momentum] Error stack:', error.stack);
      }
    }
  }
}

export async function buildMomentumSummary(
  userId: string,
  windowDays = 30,
  organizationId?: string | null
): Promise<MomentumSummary> {
  try {
    const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
    const config = organizationId
      ? await getMomentumConfig(organizationId)
      : await getMomentumConfig('');
    const scoringActive = config.enabled === true && config.engineVersion === 'v2';

    if (!prisma.momentumSignal || !prisma.momentumBadge) {
      console.warn(
        '[Momentum] Momentum tables not available. Returning empty summary. Run: npx prisma generate && npx prisma db push'
      );
      return {
        ...emptySummary(windowDays),
        enabled: config.enabled,
        engineVersion: config.engineVersion,
        scoringActive,
      };
    }

    const signals = await prisma.momentumSignal.findMany({
      where: {
        userId,
        createdAt: { gte: since },
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
      select: {
        id: true,
        signalType: true,
        weight: true,
        createdAt: true,
        sourceType: true,
        sourceId: true,
      },
    });

    await evaluateMomentumBadges(userId, signals);

    const badges = await prisma.momentumBadge.findMany({
      where: { userId },
      orderBy: { earnedAt: 'desc' },
      take: 20,
    });

    const signalsByType = signals.reduce<Record<string, number>>((acc, signal) => {
      acc[signal.signalType] = (acc[signal.signalType] ?? 0) + 1;
      return acc;
    }, {});

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const scores = {
      today: sumWeights(signals, startOfToday, config.dailyFloorEnabled, config.timezone),
      week: sumWeights(signals, weekAgo, config.dailyFloorEnabled, config.timezone),
      window: sumWeights(signals, since, config.dailyFloorEnabled, config.timezone),
    };

    // Prefer personal snapshots for trend when available; fall back to live day buckets.
    let trendDates: string[] = [];
    let trendScores: number[] = [];
    if (prisma.personalExecutionSnapshot) {
      const snaps = await prisma.personalExecutionSnapshot.findMany({
        where: {
          userId,
          snapshotDate: { gte: since },
        },
        orderBy: { snapshotDate: 'asc' },
        select: { snapshotDate: true, momentumScore: true },
      });
      if (snaps.length > 0) {
        trendDates = snaps.map((s) => s.snapshotDate.toISOString().slice(0, 10));
        trendScores = snaps.map((s) => Math.round(s.momentumScore ?? 0));
      }
    }
    if (trendDates.length === 0) {
      const byDay = new Map<string, number>();
      for (const s of signals) {
        const key = formatDayKeyInTimezone(s.createdAt, config.timezone);
        byDay.set(key, (byDay.get(key) ?? 0) + (s.weight ?? 1));
      }
      trendDates = Array.from(byDay.keys()).sort();
      trendScores = trendDates.map((d) => {
        const v = byDay.get(d) ?? 0;
        return Math.round(config.dailyFloorEnabled ? Math.max(0, v) : v);
      });
    }

    let teamInsights: MomentumSummary['teamInsights'] = null;
    if (
      organizationId &&
      config.teamVisibilityEnabled &&
      prisma.momentumSignal
    ) {
      const weekSignals = await prisma.momentumSignal.findMany({
        where: {
          organizationId,
          createdAt: { gte: weekAgo },
        },
        select: { userId: true, weight: true },
      });
      const byUser = new Map<string, number>();
      for (const s of weekSignals) {
        byUser.set(s.userId, (byUser.get(s.userId) ?? 0) + (s.weight ?? 1));
      }
      const memberCount = byUser.size;
      const orgAvgWeek =
        memberCount === 0
          ? 0
          : Math.round(
              Array.from(byUser.values()).reduce((a, b) => a + b, 0) / memberCount
            );
      teamInsights = { enabled: true, orgAvgWeek, memberCount };
    }

    return {
      windowDays,
      totalSignals: signals.length,
      signalsByType,
      recentSignals: signals.slice(0, 20).map((signal) => ({
        id: signal.id,
        signalType: signal.signalType,
        weight: signal.weight ?? 1,
        createdAt: signal.createdAt,
        sourceType: signal.sourceType,
        sourceId: signal.sourceId,
      })),
      badges: badges.map((badge) => ({
        badgeKey: badge.badgeKey,
        badgeName: badge.badgeName,
        earnedAt: badge.earnedAt,
      })),
      private: true,
      scoringActive,
      enabled: config.enabled,
      engineVersion: config.engineVersion,
      scores,
      categories: categorize(signals),
      trend: { dates: trendDates, scores: trendScores },
      teamInsights,
    };
  } catch (error: any) {
    if (
      error.code === 'P2021' ||
      error.message?.includes('does not exist') ||
      error.message?.includes('collection')
    ) {
      console.warn('[Momentum] Tables not found. Run: npx prisma db push');
      return emptySummary(windowDays);
    }
    console.error('[Momentum] Unexpected error building summary:', {
      message: error.message,
      code: error.code,
      userId,
      windowDays,
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined,
    });
    throw error;
  }
}

function countByType(signals: { signalType: string }[], type: string): number {
  return signals.filter((s) => s.signalType === type).length;
}

async function evaluateOutcomeBadges(
  userId: string,
  signals: { signalType: string; createdAt: Date }[]
): Promise<void> {
  const completed = countByType(signals, 'task_completed');
  const early = countByType(signals, 'completed_early');
  const onTime = countByType(signals, 'completed_on_time');
  const late = countByType(signals, 'completed_late');
  const firstPass = countByType(signals, 'first_pass');
  const sla = countByType(signals, 'approval_within_sla');
  const timed = early + onTime + late;

  if (completed >= 5) {
    await upsertBadge(userId, V2_MOMENTUM_BADGES.DELIVERY_CHAMPION);
  }

  if (timed >= 5 && (early + onTime) / timed >= 0.8) {
    await upsertBadge(userId, V2_MOMENTUM_BADGES.CONSISTENCY_CORE);
  }

  if (completed >= 5 && firstPass / completed >= 0.7) {
    await upsertBadge(userId, V2_MOMENTUM_BADGES.FIRST_PASS_PERFORMER);
  }

  // Fast Decider only when SLA awards are actually being earned (reliable activation).
  if (sla >= 5) {
    await upsertBadge(userId, V2_MOMENTUM_BADGES.FAST_DECIDER);
  }
}

async function evaluateLegacyVolumeBadges(
  userId: string,
  signals: { signalType: string; createdAt: Date }[]
): Promise<void> {
  const createdSignals = signals.filter(
    (signal) => signal.signalType === MomentumSignalTypes.TASK_CREATED
  );
  const clearSignals = signals.filter(
    (signal) => signal.signalType === MomentumSignalTypes.CLEAR_CREATION
  );
  const commentSignals = signals.filter(
    (signal) => signal.signalType === MomentumSignalTypes.COMMENT_ADDED
  );
  const forwardSignals = signals.filter(
    (signal) => signal.signalType === MomentumSignalTypes.TASK_FORWARDED
  );
  const dueDateApprovals = signals.filter(
    (signal) => signal.signalType === MomentumSignalTypes.DUE_DATE_APPROVED
  );

  if (createdSignals.length >= 10) {
    const clarityRatio = clearSignals.length / createdSignals.length;
    if (clarityRatio >= 0.8) {
      await upsertBadge(userId, LEGACY_MOMENTUM_BADGES.CLARITY_CRAFTER);
    }
  }

  const last14Days = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
  const recentSignals = signals.filter((signal) => signal.createdAt >= last14Days);
  if (recentSignals.length >= 15) {
    await upsertBadge(userId, LEGACY_MOMENTUM_BADGES.MOMENTUM_STARTER);
  }

  if (commentSignals.length >= 5) {
    await upsertBadge(userId, LEGACY_MOMENTUM_BADGES.SIGNAL_SENDER);
  }

  if (forwardSignals.length >= 3) {
    await upsertBadge(userId, LEGACY_MOMENTUM_BADGES.FLOW_CATALYST);
  }

  if (dueDateApprovals.length >= 2) {
    await upsertBadge(userId, LEGACY_MOMENTUM_BADGES.TIME_STEWARD);
  }
}

async function evaluateMomentumBadges(
  userId: string,
  signals: { signalType: string; createdAt: Date }[]
): Promise<void> {
  try {
    if (!prisma.momentumBadge) {
      console.warn('[Momentum] momentumBadge model not found. Skipping badge evaluation.');
      return;
    }

    // Prefer outcome badges when v2 ledger types are present for this user.
    const hasV2Outcomes = signals.some((s) =>
      [
        'task_completed',
        'completed_early',
        'completed_on_time',
        'completed_late',
        'first_pass',
        'approval_within_sla',
      ].includes(s.signalType)
    );

    if (hasV2Outcomes) {
      await evaluateOutcomeBadges(userId, signals);
    } else {
      await evaluateLegacyVolumeBadges(userId, signals);
    }
  } catch (error: any) {
    // Badge evaluation is non-blocking
    console.error('[Momentum] Badge evaluation error:', {
      message: error.message,
      code: error.code,
      userId,
      signalCount: signals.length,
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined,
    });
  }
}

async function upsertBadge(
  userId: string,
  badge: { key: string; name: string }
): Promise<void> {
  try {
    if (!prisma.momentumBadge) {
      console.warn('[Momentum] momentumBadge model not found. Cannot award badge:', badge.key);
      return;
    }

    await prisma.momentumBadge.upsert({
      where: {
        userId_badgeKey: {
          userId,
          badgeKey: badge.key,
        },
      },
      create: {
        userId,
        badgeKey: badge.key,
        badgeName: badge.name,
      },
      update: {},
    });
  } catch (error: any) {
    console.error('[Momentum] Failed to award badge:', {
      message: error.message,
      code: error.code,
      userId,
      badgeKey: badge.key,
      badgeName: badge.name,
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined,
    });
  }
}
