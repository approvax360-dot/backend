/**
 * Atomic Momentum award foundation (PR A).
 *
 * Guarantees: at most one award per (organizationId, dedupeKey).
 * Consistency: claim + signal are written together via $transaction when
 * available; otherwise a recoverable pending_signal claim is completed by
 * retry / reconcilePendingAwardClaims.
 *
 * Wired by momentumEvents when org config has enabled=true and engineVersion=v2.
 * Legacy call sites still use recordMomentumSignal when the engine is not active.
 */

import prisma from '../database';

export const AWARD_STATUS = {
  PENDING_SIGNAL: 'pending_signal',
  COMPLETED: 'completed',
} as const;

export type AwardStatus = (typeof AWARD_STATUS)[keyof typeof AWARD_STATUS];

export type AwardMomentumInput = {
  organizationId: string;
  userId: string;
  signalType: string;
  dedupeKey: string;
  weight: number;
  sourceType?: string;
  sourceId?: string;
  metadata?: Record<string, unknown>;
};

export type AwardMomentumResult =
  | { status: 'awarded'; claimId: string; signalId: string }
  | { status: 'already_awarded'; claimId: string; signalId: string | null }
  | { status: 'skipped_zero_weight' }
  | { status: 'skipped_missing_org' }
  | { status: 'pending_retry'; claimId: string; error?: string }
  | { status: 'unavailable'; error: string };

type SignalPayload = {
  userId: string;
  signalType: string;
  weight: number;
  sourceType?: string;
  sourceId?: string;
  metadata?: string;
  dedupeKey: string;
  organizationId: string;
};

function isUniqueConflict(error: any): boolean {
  return (
    error?.code === 'P2002' ||
    error?.code === 11000 ||
    String(error?.message || '').toLowerCase().includes('duplicate') ||
    String(error?.message || '').toLowerCase().includes('e11000')
  );
}

function buildPayload(input: AwardMomentumInput): SignalPayload {
  return {
    userId: input.userId,
    signalType: input.signalType,
    weight: input.weight,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    metadata: input.metadata ? JSON.stringify(input.metadata) : undefined,
    dedupeKey: input.dedupeKey,
    organizationId: input.organizationId,
  };
}

async function findClaim(organizationId: string, dedupeKey: string) {
  return prisma.momentumAwardClaim.findUnique({
    where: {
      organizationId_dedupeKey: { organizationId, dedupeKey },
    },
  });
}

async function createSignalFromPayload(payload: SignalPayload) {
  return prisma.momentumSignal.create({
    data: {
      userId: payload.userId,
      organizationId: payload.organizationId,
      signalType: payload.signalType,
      weight: payload.weight,
      sourceType: payload.sourceType,
      sourceId: payload.sourceId,
      dedupeKey: payload.dedupeKey,
      metadata: payload.metadata,
    },
  });
}

async function markClaimCompleted(claimId: string, signalId: string) {
  return prisma.momentumAwardClaim.update({
    where: { id: claimId },
    data: {
      status: AWARD_STATUS.COMPLETED,
      signalId,
      completedAt: new Date(),
    },
  });
}

/**
 * Prefer a single MongoDB transaction (supported when replica set is enabled —
 * this codebase already uses prisma.$transaction widely).
 * Fall back to claim-first recoverable path if the transaction fails.
 */
async function tryTransactionalAward(
  input: AwardMomentumInput,
  payload: SignalPayload
): Promise<AwardMomentumResult | null> {
  try {
    const result = await prisma.$transaction(async (tx) => {
      const claim = await tx.momentumAwardClaim.create({
        data: {
          organizationId: input.organizationId,
          dedupeKey: input.dedupeKey,
          signalType: input.signalType,
          userId: input.userId,
          status: AWARD_STATUS.COMPLETED,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          payload: JSON.stringify(payload),
          completedAt: new Date(),
        },
      });

      const signal = await tx.momentumSignal.create({
        data: {
          userId: payload.userId,
          organizationId: payload.organizationId,
          signalType: payload.signalType,
          weight: payload.weight,
          sourceType: payload.sourceType,
          sourceId: payload.sourceId,
          dedupeKey: payload.dedupeKey,
          metadata: payload.metadata,
        },
      });

      const completed = await tx.momentumAwardClaim.update({
        where: { id: claim.id },
        data: { signalId: signal.id },
      });

      return { claimId: completed.id, signalId: signal.id };
    });

    return { status: 'awarded', claimId: result.claimId, signalId: result.signalId };
  } catch (error: any) {
    if (isUniqueConflict(error)) {
      return null; // caller will load existing claim
    }
    // Transactions may fail without a replica set — fall through to recoverable path.
    console.warn('[MomentumAward] Transaction unavailable or failed; using recoverable path:', {
      message: error?.message,
      code: error?.code,
      dedupeKey: input.dedupeKey,
      organizationId: input.organizationId,
    });
    return null;
  }
}

async function completePendingClaim(
  claimId: string,
  payload: SignalPayload
): Promise<AwardMomentumResult> {
  try {
    // Idempotent: if a signal was already written for this dedupe key, reuse it.
    const existingSignal = await prisma.momentumSignal.findFirst({
      where: {
        organizationId: payload.organizationId,
        dedupeKey: payload.dedupeKey,
      },
      orderBy: { createdAt: 'asc' },
    });

    const signal = existingSignal ?? (await createSignalFromPayload(payload));
    await markClaimCompleted(claimId, signal.id);
    return {
      status: existingSignal ? 'already_awarded' : 'awarded',
      claimId,
      signalId: signal.id,
    };
  } catch (error: any) {
    console.error('[MomentumAward] Failed to complete pending claim:', {
      claimId,
      message: error?.message,
      code: error?.code,
    });
    return {
      status: 'pending_retry',
      claimId,
      error: error?.message,
    };
  }
}

async function recoverableAward(
  input: AwardMomentumInput,
  payload: SignalPayload
): Promise<AwardMomentumResult> {
  try {
    const claim = await prisma.momentumAwardClaim.create({
      data: {
        organizationId: input.organizationId,
        dedupeKey: input.dedupeKey,
        signalType: input.signalType,
        userId: input.userId,
        status: AWARD_STATUS.PENDING_SIGNAL,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        payload: JSON.stringify(payload),
      },
    });
    return completePendingClaim(claim.id, payload);
  } catch (error: any) {
    if (!isUniqueConflict(error)) {
      console.error('[MomentumAward] Claim create failed:', {
        message: error?.message,
        code: error?.code,
        dedupeKey: input.dedupeKey,
      });
      return { status: 'unavailable', error: error?.message || 'claim_create_failed' };
    }

    const existing = await findClaim(input.organizationId, input.dedupeKey);
    if (!existing) {
      return { status: 'unavailable', error: 'unique_conflict_but_claim_missing' };
    }

    if (existing.status === AWARD_STATUS.COMPLETED) {
      return {
        status: 'already_awarded',
        claimId: existing.id,
        signalId: existing.signalId,
      };
    }

    // Recoverable: claim exists without confirmed signal.
    let recoveryPayload = payload;
    if (existing.payload) {
      try {
        recoveryPayload = JSON.parse(existing.payload) as SignalPayload;
      } catch {
        recoveryPayload = payload;
      }
    }
    return completePendingClaim(existing.id, recoveryPayload);
  }
}

/**
 * Atomically award a Momentum signal for an organization-scoped dedupe key.
 * Safe to call concurrently; duplicates resolve to already_awarded.
 */
export async function awardMomentumSignal(
  input: AwardMomentumInput
): Promise<AwardMomentumResult> {
  try {
    if (!input.organizationId) {
      return { status: 'skipped_missing_org' };
    }
    if (!input.dedupeKey || !input.userId || !input.signalType) {
      return { status: 'unavailable', error: 'invalid_input' };
    }
    if (!Number.isFinite(input.weight) || input.weight === 0) {
      return { status: 'skipped_zero_weight' };
    }
    if (!prisma.momentumAwardClaim || !prisma.momentumSignal) {
      return {
        status: 'unavailable',
        error: 'Momentum award models unavailable. Run: npx prisma generate && npx prisma db push',
      };
    }

    const payload = buildPayload(input);

    const existing = await findClaim(input.organizationId, input.dedupeKey);
    if (existing?.status === AWARD_STATUS.COMPLETED) {
      return {
        status: 'already_awarded',
        claimId: existing.id,
        signalId: existing.signalId,
      };
    }
    if (existing?.status === AWARD_STATUS.PENDING_SIGNAL) {
      let recoveryPayload = payload;
      if (existing.payload) {
        try {
          recoveryPayload = JSON.parse(existing.payload) as SignalPayload;
        } catch {
          recoveryPayload = payload;
        }
      }
      return completePendingClaim(existing.id, recoveryPayload);
    }

    const txResult = await tryTransactionalAward(input, payload);
    if (txResult) return txResult;

    // Unique conflict during transaction, or transaction unsupported → recoverable path.
    const afterTx = await findClaim(input.organizationId, input.dedupeKey);
    if (afterTx?.status === AWARD_STATUS.COMPLETED) {
      return {
        status: 'already_awarded',
        claimId: afterTx.id,
        signalId: afterTx.signalId,
      };
    }
    if (afterTx?.status === AWARD_STATUS.PENDING_SIGNAL) {
      let recoveryPayload = payload;
      if (afterTx.payload) {
        try {
          recoveryPayload = JSON.parse(afterTx.payload) as SignalPayload;
        } catch {
          recoveryPayload = payload;
        }
      }
      return completePendingClaim(afterTx.id, recoveryPayload);
    }

    return recoverableAward(input, payload);
  } catch (error: any) {
    console.error('[MomentumAward] Unexpected award error:', {
      message: error?.message,
      code: error?.code,
      dedupeKey: input.dedupeKey,
      organizationId: input.organizationId,
    });
    return { status: 'unavailable', error: error?.message || 'unexpected_error' };
  }
}

/**
 * Resolve organizationId for a task. Never trusts client-supplied org for scoring.
 * Returns null when the task has no tenant (do not score).
 */
export async function resolveTaskOrganizationId(taskId: string): Promise<string | null> {
  if (!taskId) return null;
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { organizationId: true },
  });
  return task?.organizationId ?? null;
}

/**
 * Reconcile claims stuck in pending_signal (claim succeeded, signal write failed).
 * Safe to run periodically; never deletes claims; never rewrites historical signals.
 */
export async function reconcilePendingAwardClaims(options?: {
  olderThanMs?: number;
  limit?: number;
  organizationId?: string;
}): Promise<{ scanned: number; completed: number; failed: number }> {
  const olderThanMs = options?.olderThanMs ?? 60_000;
  const limit = Math.min(options?.limit ?? 100, 500);
  const cutoff = new Date(Date.now() - olderThanMs);

  if (!prisma.momentumAwardClaim) {
    return { scanned: 0, completed: 0, failed: 0 };
  }

  const pending = await prisma.momentumAwardClaim.findMany({
    where: {
      status: AWARD_STATUS.PENDING_SIGNAL,
      updatedAt: { lte: cutoff },
      ...(options?.organizationId ? { organizationId: options.organizationId } : {}),
    },
    orderBy: { updatedAt: 'asc' },
    take: limit,
  });

  let completed = 0;
  let failed = 0;

  for (const claim of pending) {
    if (!claim.payload) {
      failed += 1;
      continue;
    }
    let payload: SignalPayload;
    try {
      payload = JSON.parse(claim.payload) as SignalPayload;
    } catch {
      failed += 1;
      continue;
    }
    const result = await completePendingClaim(claim.id, payload);
    if (result.status === 'awarded' || result.status === 'already_awarded') {
      completed += 1;
    } else {
      failed += 1;
    }
  }

  return { scanned: pending.length, completed, failed };
}
