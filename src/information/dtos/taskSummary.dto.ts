/** Due-date urgency for attention-first listing and color coding. */
export type DueDateUrgency = 'overdue' | 'today' | 'tomorrow' | 'upcoming' | 'none';

/**
 * Workflow context — reserved for ApprovaX workflow model evolution.
 * Phase 1: fields omitted; shape is stable for future providers.
 */
export interface TaskSummaryWorkflowContext {
  workflowStage?: string | null;
  currentHolder?: { id: string; name: string } | null;
  awaitingActionFrom?: { id: string; name: string } | null;
  originator?: { id: string; name: string } | null;
  returnPath?: string | null;
  approvalState?: string | null;
}

/** P0 — one workspace row (not Complete Task). */
export interface TaskSummaryItemDto {
  id: string;
  title: string;
  status: string;
  priority: string | null;
  flag: { id: string; name: string; color?: string | null } | null;
  startDate: string | null;
  dueDate: string | null;
  dueDateUrgency: DueDateUrgency;
  dueDateLabel: string;
  updatedAt: string;
  assignee: {
    id: string;
    name: string;
    email: string;
    department?: { id: string; name: string } | null;
  } | null;
  creator: { id: string; name: string; email: string } | null;
  project: { id: string; name: string; color?: string | null } | null;
  folder: { id: string; name: string; color?: string | null } | null;
  departmentId: string | null;
  parentTaskId: string | null;
  recurrenceType: string | null;
  reminderType: string | null;
  lastReminderSentAt: string | null;
  reminderAcknowledgedAt: string | null;
  approvalType: string;
  requiresResubmission: boolean;
  permissions: {
    canView: boolean;
    canEdit: boolean;
    canDelete: boolean;
  };
  counts: {
    subtasks: number;
    comments: number;
    attachments: number;
    pendingApprovers: number;
  };
  latestComment: {
    id: string;
    content: string;
    createdAt: string;
    user: { id: string; name: string };
  } | null;
  /** Stable sort key for cursor migration (dueDateAttention + updatedAt). */
  sortKey: string;
  /** Workflow-aware extension point — populated in future gates. */
  workflow?: TaskSummaryWorkflowContext;
}

/** Pagination-agnostic page envelope (offset today; cursor via nextCursor later). */
export interface TaskSummaryPageDto {
  items: TaskSummaryItemDto[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  /** Present when cursor pagination is enabled; null in offset mode. */
  nextCursor: string | null;
}
