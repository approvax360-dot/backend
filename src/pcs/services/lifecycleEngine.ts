import {
  LifecycleTransitionContext,
  LifecycleTransitionResult,
  PcsLifecycleStatus,
  PcsReadinessState,
} from '../types';

const VALID_STATUSES: PcsLifecycleStatus[] = [
  'draft',
  'planned',
  'ready',
  'in_progress',
  'blocked',
  'completed',
  'verified',
];

/** Allowed transitions keyed by from-status */
const TRANSITION_TARGETS: Record<PcsLifecycleStatus, PcsLifecycleStatus[]> = {
  draft: ['planned'],
  planned: ['ready'],
  ready: ['in_progress', 'blocked'],
  in_progress: ['blocked', 'completed'],
  blocked: ['in_progress'],
  completed: ['verified'],
  verified: [],
};

export function isValidLifecycleStatus(status: string): status is PcsLifecycleStatus {
  return (VALID_STATUSES as string[]).includes(status);
}

export function getAllowedTransitions(from: PcsLifecycleStatus): PcsLifecycleStatus[] {
  return [...TRANSITION_TARGETS[from]];
}

/**
 * Evaluate whether a Work Package instance may transition to `toStatus`.
 * Invalid transitions are rejected with an explicit reason (invariant S3 / never silent).
 */
export function evaluateTransition(
  from: PcsLifecycleStatus,
  to: PcsLifecycleStatus,
  ctx: LifecycleTransitionContext
): LifecycleTransitionResult {
  const base: LifecycleTransitionResult = { allowed: false, from, to };

  if (from === to) {
    return { ...base, reason: 'Already in target status' };
  }

  // Admin rollback: any status → draft
  if (to === 'draft') {
    if (!ctx.isAdminRollback) {
      return { ...base, reason: 'Rollback to draft requires admin action with reason' };
    }
    if (!ctx.rollbackReason?.trim()) {
      return { ...base, reason: 'Rollback reason is required' };
    }
    return { allowed: true, from, to };
  }

  if (!TRANSITION_TARGETS[from].includes(to)) {
    return {
      ...base,
      reason: `Invalid transition: ${from} → ${to}. Allowed: ${TRANSITION_TARGETS[from].join(', ') || 'none'}`,
    };
  }

  switch (`${from}->${to}`) {
    case 'draft->planned': {
      if (ctx.workItemCount < 1) {
        return { ...base, reason: 'At least one Work Item is required before planned (invariant P2)' };
      }
      if (!ctx.plannedStart || !ctx.plannedFinish) {
        return { ...base, reason: 'Planned start and finish dates are required before planned' };
      }
      return { allowed: true, from, to };
    }

    case 'planned->ready': {
      // Phase 1A: constraint/dependency stubs default to satisfied when not provided
      if (ctx.hasBlockingConstraints === true) {
        return { ...base, reason: 'Blocking constraints prevent ready state' };
      }
      if (ctx.dependenciesSatisfied === false) {
        return { ...base, reason: 'Dependency guards not satisfied' };
      }
      return { allowed: true, from, to };
    }

    case 'ready->in_progress': {
      if (!ctx.hasStartSignal) {
        return { ...base, reason: 'Explicit start action or progress event required' };
      }
      return { allowed: true, from, to };
    }

    case 'ready->blocked':
    case 'in_progress->blocked':
      return { allowed: true, from, to };

    case 'blocked->in_progress': {
      if (ctx.hasBlockingConstraints === true) {
        return { ...base, reason: 'Blocking constraints must be cleared before resuming' };
      }
      return { allowed: true, from, to };
    }

    case 'in_progress->completed': {
      const threshold = ctx.completionThreshold ?? 100;
      if (!ctx.allWorkItemsComplete) {
        return { ...base, reason: 'All Work Items must be complete' };
      }
      if ((ctx.progressPercent ?? 0) < threshold) {
        return {
          ...base,
          reason: `Progress must be at least ${threshold}% (current: ${ctx.progressPercent ?? 0}%)`,
        };
      }
      return { allowed: true, from, to };
    }

    case 'completed->verified': {
      if (!ctx.hasReviewerSignOff) {
        return { ...base, reason: 'Reviewer sign-off required for verified' };
      }
      return { allowed: true, from, to };
    }

    default:
      return { ...base, reason: `Unhandled transition: ${from} → ${to}` };
  }
}

/** Phase 1A readiness stub — full engine in 1B when constraints exist */
export function computeReadinessState(
  lifecycleStatus: PcsLifecycleStatus,
  ctx: Pick<LifecycleTransitionContext, 'hasBlockingConstraints' | 'dependenciesSatisfied'>
): PcsReadinessState {
  if (lifecycleStatus === 'draft') {
    return 'not_evaluated';
  }
  if (ctx.hasBlockingConstraints === true) {
    return 'not_ready';
  }
  if (ctx.dependenciesSatisfied === false) {
    return 'not_ready';
  }
  if (lifecycleStatus === 'blocked') {
    return 'not_ready';
  }
  if (lifecycleStatus === 'in_progress' || lifecycleStatus === 'completed' || lifecycleStatus === 'verified') {
    return 'ready';
  }
  if (lifecycleStatus === 'ready' || lifecycleStatus === 'planned') {
    return 'ready';
  }
  return 'not_evaluated';
}

export function logTransitionRejection(result: LifecycleTransitionResult, instanceId?: string): void {
  if (!result.allowed) {
    console.warn('[PCS Lifecycle] Transition rejected', {
      instanceId,
      from: result.from,
      to: result.to,
      reason: result.reason,
    });
  }
}
