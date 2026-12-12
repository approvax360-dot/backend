/**
 * P0 — Workspace task list (Table + List share one contract).
 *
 * Business question (user-centric):
 * What requires my attention right now, and what action is expected from me?
 */
export const TASK_SUMMARY_CONTRACT = {
  businessQuestion:
    'What requires my attention right now, and what action is expected from me?',
  layer: 'P0' as const,
  lifetime: 'HOT' as const,
  classification: 'Transactional' as const,
  performanceBudgetMs: 150,
  performanceBudgetKb: 100,
  cognitiveBudget: {
    maxRowsFirstPaint: 25,
    serverPageSize: 50,
    loadMoreStep: 50,
    filterChipsVisible: 8,
    latestCommentMaxChars: 120,
  },
  defaultPageSize: 50,
  maxPageSize: 100,
  /**
   * Soft contract note — actual task-module store uses taskReadCache:
   * 7-day TTL + LRU + sliding refresh in the last hour when accessed often.
   * Mutations still call invalidateTaskListCachesForOrg().
   */
  cacheTtlMs: 7 * 24 * 60 * 60 * 1000,
  /** Pagination-agnostic: offset today; cursor-ready via sortKey tiebreaker. */
  sortDefault: {
    field: 'dueDateAttention' as const,
    direction: 'asc' as const,
    tiebreaker: 'updatedAt' as const,
  },
};

/** Reserved workflow fields — populated from generic task list (Gate 2+). */
export type TaskSummaryWorkflowField =
  | 'workflowStage'
  | 'currentHolder'
  | 'awaitingActionFrom'
  | 'originator'
  | 'returnPath'
  | 'approvalState';

export const TASK_SUMMARY_WORKFLOW_RESERVED: readonly TaskSummaryWorkflowField[] = [
  'workflowStage',
  'currentHolder',
  'awaitingActionFrom',
  'originator',
  'returnPath',
  'approvalState',
] as const;
