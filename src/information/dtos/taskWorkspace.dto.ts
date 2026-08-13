import {
  TaskSummaryItemDto,
  TaskSummaryWorkflowContext,
} from './taskSummary.dto';

export type WorkflowStepState = 'done' | 'current' | 'upcoming';

export interface TaskWorkspaceWorkflowStep {
  id: string;
  label: string;
  state: WorkflowStepState;
  holder?: { id: string; name: string } | null;
}

export interface TaskWorkspaceActionsDto {
  canApprove: boolean;
  canReject: boolean;
  canForward: boolean;
  canStart: boolean;
  canSubmitForApproval: boolean;
  canEdit: boolean;
  canDelete: boolean;
  primaryAction: 'approve' | 'reject' | 'start' | 'submit' | 'forward' | null;
}

export interface TaskWorkspaceFlagsDto {
  requiresResubmission: boolean;
  hasBeenForwarded: boolean;
  isRecurringInstance: boolean;
  parentTaskId: string | null;
  incompleteChecklistBlocksSubmit: boolean;
}

/** P0 — instant first paint for Task Workspace (/tasks/:id). */
export interface TaskWorkspaceP0Dto extends TaskSummaryItemDto {
  workflow: TaskSummaryWorkflowContext & {
    steps: TaskWorkspaceWorkflowStep[];
  };
  actions: TaskWorkspaceActionsDto;
  checklist: { total: number; completed: number };
  flags: TaskWorkspaceFlagsDto;
}
