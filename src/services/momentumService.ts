import prisma from '../database';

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

type MomentumSummary = {
  windowDays: number;
  totalSignals: number;
  signalsByType: Record<string, number>;
  recentSignals: Array<{
    id: string;
    signalType: string;
    createdAt: Date;
    sourceType?: string | null;
    sourceId?: string | null;
  }>;
  badges: Array<{
    badgeKey: string;
    badgeName: string;
    earnedAt: Date;
  }>;
};

const MOMENTUM_BADGES = {
  CLARITY_CRAFTER: {
    key: 'clarity_crafter',
    name: 'Clarity Crafter',
  },
  MOMENTUM_STARTER: {
    key: 'momentum_starter',
    name: 'Momentum Starter',
  },
  SIGNAL_SENDER: {
    key: 'signal_sender',
    name: 'Signal Sender',
  },
  FLOW_CATALYST: {
    key: 'flow_catalyst',
    name: 'Flow Catalyst',
  },
  TIME_STEWARD: {
    key: 'time_steward',
    name: 'Time Steward',
  },
} as const;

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

export async function buildMomentumSummary(userId: string, windowDays = 30): Promise<MomentumSummary> {
  try {
    const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);

    // Check if momentumSignal model exists in Prisma client
    if (!prisma.momentumSignal || !prisma.momentumBadge) {
      const errorMsg = '[Momentum] Momentum tables not available. Returning empty summary. Run: npx prisma generate && npx prisma db push';
      console.warn(errorMsg);
      if (process.env.NODE_ENV === 'development') {
        console.warn('[Momentum] Available Prisma models:', Object.keys(prisma).filter(key => !key.startsWith('$') && !key.startsWith('_')));
      }
      return {
        windowDays,
        totalSignals: 0,
        signalsByType: {},
        recentSignals: [],
        badges: [],
      };
    }

    const signals = await prisma.momentumSignal.findMany({
      where: {
        userId,
        createdAt: { gte: since },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    await evaluateMomentumBadges(userId, signals);

    const badges = await prisma.momentumBadge.findMany({
      where: { userId },
      orderBy: { earnedAt: 'desc' },
    });

    const signalsByType = signals.reduce<Record<string, number>>((acc, signal) => {
      acc[signal.signalType] = (acc[signal.signalType] ?? 0) + 1;
      return acc;
    }, {});

    return {
      windowDays,
      totalSignals: signals.length,
      signalsByType,
      recentSignals: signals.slice(0, 20).map(signal => ({
        id: signal.id,
        signalType: signal.signalType,
        createdAt: signal.createdAt,
        sourceType: signal.sourceType,
        sourceId: signal.sourceId,
      })),
      badges: badges.map(badge => ({
        badgeKey: badge.badgeKey,
        badgeName: badge.badgeName,
        earnedAt: badge.earnedAt,
      })),
    };
  } catch (error: any) {
    // If tables don't exist yet, return empty summary
    if (error.code === 'P2021' || error.message?.includes('does not exist') || error.message?.includes('collection')) {
      console.warn('[Momentum] Tables not found. Run: npx prisma db push');
      console.warn('[Momentum] Error details:', {
        code: error.code,
        message: error.message,
        userId,
        windowDays,
      });
      return {
        windowDays,
        totalSignals: 0,
        signalsByType: {},
        recentSignals: [],
        badges: [],
      };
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

async function evaluateMomentumBadges(userId: string, signals: { signalType: string; createdAt: Date }[]): Promise<void> {
  try {
    if (!prisma.momentumBadge) {
      console.warn('[Momentum] momentumBadge model not found. Skipping badge evaluation.');
      return;
    }

    const createdSignals = signals.filter(signal => signal.signalType === MomentumSignalTypes.TASK_CREATED);
    const clearSignals = signals.filter(signal => signal.signalType === MomentumSignalTypes.CLEAR_CREATION);
    const commentSignals = signals.filter(signal => signal.signalType === MomentumSignalTypes.COMMENT_ADDED);
    const forwardSignals = signals.filter(signal => signal.signalType === MomentumSignalTypes.TASK_FORWARDED);
    const dueDateApprovals = signals.filter(signal => signal.signalType === MomentumSignalTypes.DUE_DATE_APPROVED);

    if (createdSignals.length >= 10) {
      const clarityRatio = clearSignals.length / createdSignals.length;
      if (clarityRatio >= 0.8) {
        await upsertBadge(userId, MOMENTUM_BADGES.CLARITY_CRAFTER);
      }
    }

    const last14Days = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    const recentSignals = signals.filter(signal => signal.createdAt >= last14Days);
    if (recentSignals.length >= 15) {
      await upsertBadge(userId, MOMENTUM_BADGES.MOMENTUM_STARTER);
    }

    if (commentSignals.length >= 5) {
      await upsertBadge(userId, MOMENTUM_BADGES.SIGNAL_SENDER);
    }

    if (forwardSignals.length >= 3) {
      await upsertBadge(userId, MOMENTUM_BADGES.FLOW_CATALYST);
    }

    if (dueDateApprovals.length >= 2) {
      await upsertBadge(userId, MOMENTUM_BADGES.TIME_STEWARD);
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
