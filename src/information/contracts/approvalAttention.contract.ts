/** P0 — Approval Bucket pending list cognitive + performance budgets. */
export const APPROVAL_ATTENTION_CONTRACT = {
  businessQuestion: 'What approvals require my action now?',
  layer: 'P0' as const,
  lifetime: 'HOT' as const,
  classification: 'Derived' as const,
  performanceBudgetMs: 200,
  performanceBudgetKb: 50,
  cognitiveBudget: {
    summaryLines: 1,
    maxCardsFirstPaint: 20,
    loadMoreStep: 20,
    sectionHeaders: 3,
    filterTabs: 5,
    actionsPerCard: 3,
  },
  defaultPageSize: 20,
  maxPageSize: 50,
  cacheTtlMs: 30_000,
};

/** P0 — Sidebar badge count. */
export const APPROVAL_COUNT_CONTRACT = {
  businessQuestion: 'How many approvals need me?',
  layer: 'P0' as const,
  lifetime: 'HOT' as const,
  classification: 'Analytical' as const,
  performanceBudgetMs: 100,
  performanceBudgetKb: 1,
  cognitiveBudget: { maxNumbers: 1 },
  cacheTtlMs: 30_000,
};

/** P3 — Approval history tabs. */
export const APPROVAL_HISTORY_CONTRACT = {
  businessQuestion: 'What did I already decide?',
  layer: 'P3' as const,
  lifetime: 'ARCHIVE' as const,
  classification: 'Historical' as const,
  performanceBudgetMs: 500,
  defaultPageSize: 20,
  loadMoreStep: 20,
  cacheTtlMs: 60_000,
};

export type ApprovalAttentionType = 'task' | 'document' | 'due_date_change';

export type ApprovalFilterStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'changes_requested';
