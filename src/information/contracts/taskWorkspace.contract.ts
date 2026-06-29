/**
 * P0 — Task Workspace (decision workspace for a single task).
 *
 * Business question:
 * I have decided to work on this task. What do I need to understand and do immediately?
 */
export const TASK_WORKSPACE_CONTRACT = {
  businessQuestion:
    'I have decided to work on this task. What do I need to understand and do immediately?',
  layer: 'P0' as const,
  lifetime: 'HOT' as const,
  classification: 'Transactional' as const,
  performanceBudgetMs: 150,
  performanceBudgetKb: 8,
  cognitiveBudget: {
    maxWorkflowSteps: 7,
    latestCommentMaxChars: 120,
  },
  cacheTtlMs: 0,
};
