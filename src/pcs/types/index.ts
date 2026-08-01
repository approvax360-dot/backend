/** PCS lifecycle statuses for Work Package instances (§3.1) */
export type PcsLifecycleStatus =
  | 'draft'
  | 'planned'
  | 'ready'
  | 'in_progress'
  | 'blocked'
  | 'completed'
  | 'verified';

/** Computed readiness — not manually set in normal flow */
export type PcsReadinessState =
  | 'not_evaluated'
  | 'not_ready'
  | 'ready'
  | 'at_risk';

/** Planning Unit node status */
export type PcsPlanningUnitStatus = 'planned' | 'active' | 'complete' | 'on_hold';

export interface LifecycleTransitionContext {
  workItemCount: number;
  plannedStart?: Date | null;
  plannedFinish?: Date | null;
  /** Phase 1A stub — full constraint eval in 1B */
  hasBlockingConstraints?: boolean;
  /** Phase 1A stub — dependency engine result */
  dependenciesSatisfied?: boolean;
  /** All work items marked complete */
  allWorkItemsComplete?: boolean;
  /** Package progress 0–100 */
  progressPercent?: number;
  /** Minimum progress threshold to complete (default 100) */
  completionThreshold?: number;
  /** Explicit start or progress event recorded */
  hasStartSignal?: boolean;
  /** Reviewer sign-off for verified transition */
  hasReviewerSignOff?: boolean;
  /** Admin rollback to draft */
  isAdminRollback?: boolean;
  rollbackReason?: string;
}

export interface LifecycleTransitionResult {
  allowed: boolean;
  from: PcsLifecycleStatus;
  to: PcsLifecycleStatus;
  reason?: string;
}

export interface PlanningUnitTreeNode {
  id: string;
  organizationId: string;
  projectId: string;
  parentNodeId: string | null;
  planningUnitTypeId: string;
  code: string;
  name: string;
  sortOrder: number;
  status: string;
  metadata: string | null;
  externalRef: string | null;
  tags: string[];
  createdAt: Date;
  updatedAt: Date;
  children: PlanningUnitTreeNode[];
}

export const PCS_FEATURE_KEY = 'project_control';

/** Dependency rule types supported in Phase 1A evaluation */
export type PcsDependencyRuleType =
  | 'finish_to_start'
  | 'lag'
  | 'hard'
  | 'soft'
  | 'start_to_start'
  | 'approval_gate'
  | 'constraint_gate';
