/** P0 — Workspace My Focus summary cards (distinct from TaskSummary list). */
export const WORKSPACE_FOCUS_CONTRACT = {
  businessQuestion: 'What should I prioritize today, and how urgent is each bucket?',
  layer: 'P0' as const,
  lifetime: 'HOT' as const,
  classification: 'Analytical' as const,
  performanceBudgetMs: 100,
  performanceBudgetKb: 2,
  cognitiveBudget: { maxCards: 5 },
  /** Same policy as task summary — see taskReadCache (7d TTL + LRU + slide). */
  cacheTtlMs: 7 * 24 * 60 * 60 * 1000,
};

/** Needs-attention = overdue | due today | pending approval | resubmission required. */
export const NEEDS_ATTENTION_STATUSES = [
  'overdue',
  'pending_approval',
  'changes_requested',
  'rejected',
] as const;
