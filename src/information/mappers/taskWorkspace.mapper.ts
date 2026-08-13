import { AuthorizedContext } from '../../middleware/authorizedContext';
import { isNextApprover } from '../../utils/approvalUtils';
import { TASK_WORKSPACE_CONTRACT } from '../contracts/taskWorkspace.contract';
import {
  TaskWorkspaceActionsDto,
  TaskWorkspaceFlagsDto,
  TaskWorkspaceP0Dto,
  TaskWorkspaceWorkflowStep,
  WorkflowStepState,
} from '../dtos/taskWorkspace.dto';
import { mapLatestComment, mapTaskToSummaryItem } from './taskSummary.mapper';
import { TaskWorkspaceRawRow } from '../repositories/task/taskWorkspaceRepository';

type ApproverRow = TaskWorkspaceRawRow['approvers'][number];

function stepStateForApprover(
  approver: ApproverRow,
  allApprovers: ApproverRow[],
): WorkflowStepState {
  if (approver.status === 'approved' || approver.status === 'rejected') {
    return 'done';
  }
  const prevAllApproved = allApprovers
    .filter((a) => a.levelOrder < approver.levelOrder)
    .every((a) => a.status === 'approved');
  return prevAllApproved ? 'current' : 'upcoming';
}

export function buildWorkflowSteps(row: TaskWorkspaceRawRow): TaskWorkspaceWorkflowStep[] {
  const steps: TaskWorkspaceWorkflowStep[] = [];

  if (row.creator) {
    steps.push({
      id: 'originator',
      label: 'Originator',
      state: 'done',
      holder: { id: row.creator.id, name: row.creator.name },
    });
  }

  for (const node of row.nodes) {
    steps.push({
      id: `forward-${node.id}`,
      label: 'Forwarded to',
      state: 'done',
      holder: { id: node.toUser.id, name: node.toUser.name },
    });
  }

  const activeWorkStatuses = ['open', 'in_progress', 'overdue'];
  if (row.assignee && activeWorkStatuses.includes(row.status)) {
    steps.push({
      id: 'assignee',
      label: row.status === 'in_progress' ? 'In progress' : 'Assignee',
      state: 'current',
      holder: { id: row.assignee.id, name: row.assignee.name },
    });
  }

  const approvers = row.approvers ?? [];
  for (let i = 0; i < approvers.length; i++) {
    const approver = approvers[i];
    const isLast = i === approvers.length - 1;
    steps.push({
      id: `approver-${approver.id}`,
      label: isLast ? 'Final approval' : `Approval ${approver.levelOrder}`,
      state: stepStateForApprover(approver, approvers),
      holder: approver.approver
        ? { id: approver.approver.id, name: approver.approver.name }
        : null,
    });
  }

  if (row.status === 'completed') {
    steps.push({
      id: 'completed',
      label: 'Completed',
      state: 'done',
      holder: null,
    });
  }

  return steps.slice(0, TASK_WORKSPACE_CONTRACT.cognitiveBudget.maxWorkflowSteps);
}

function deriveApprovalState(row: TaskWorkspaceRawRow): string {
  if (row.status === 'rejected') return 'rejected';
  if (row.status === 'completed') return 'approved';
  if (row.status !== 'pending_approval') return 'none';

  const current = row.approvers.find(
    (a) => stepStateForApprover(a, row.approvers) === 'current',
  );
  if (current?.approver) {
    return `waiting_on_${current.approver.name.replace(/\s+/g, '_').toLowerCase()}`;
  }
  return 'pending_approval';
}

function isUserNextApprover(
  userId: string,
  approvers: ApproverRow[],
): boolean {
  const userApproval = approvers.find(
    (a) => a.approverUserId === userId && a.status === 'pending',
  );
  if (!userApproval) return false;
  return isNextApprover(
    { levelOrder: userApproval.levelOrder, status: userApproval.status },
    approvers.map((a) => ({ levelOrder: a.levelOrder, status: a.status })),
  );
}

export function computeTaskWorkspaceActions(
  ctx: AuthorizedContext,
  row: TaskWorkspaceRawRow,
  checklist: { total: number; completed: number },
): TaskWorkspaceActionsDto {
  const userId = ctx.userId;
  const isAdmin = ctx.role === 'admin';
  const isCreator = row.creatorId === userId;
  const isAssignee = row.assigneeId === userId;
  const canEdit = isAdmin || isCreator;
  const canActOnTask = isAdmin || isAssignee;

  const canApprove =
    row.status === 'pending_approval' && isUserNextApprover(userId, row.approvers);
  const canReject = canApprove;

  const canForward =
    canActOnTask &&
    row.status === 'in_progress' &&
    (row.nodes?.length ?? 0) >= 0;

  const canStart = canActOnTask && row.status === 'open';

  const incompleteChecklist =
    checklist.total > 0 && checklist.completed < checklist.total;
  const canSubmitForApproval =
    canActOnTask &&
    (row.status === 'in_progress' || row.status === 'overdue' || row.status === 'at_risk') &&
    !incompleteChecklist;

  let primaryAction: TaskWorkspaceActionsDto['primaryAction'] = null;
  if (canApprove) primaryAction = 'approve';
  else if (canStart) primaryAction = 'start';
  else if (canSubmitForApproval) primaryAction = 'submit';

  return {
    canApprove,
    canReject,
    canForward,
    canStart,
    canSubmitForApproval,
    canEdit,
    canDelete: isAdmin,
    primaryAction,
  };
}

export function computeTaskWorkspaceFlags(
  row: TaskWorkspaceRawRow,
  checklist: { total: number; completed: number },
): TaskWorkspaceFlagsDto {
  const incompleteChecklist =
    checklist.total > 0 && checklist.completed < checklist.total;
  return {
    requiresResubmission: row.requiresResubmission,
    hasBeenForwarded: (row.nodes?.length ?? 0) > 0,
    isRecurringInstance: !!row.parentTaskId,
    parentTaskId: row.parentTaskId,
    incompleteChecklistBlocksSubmit: incompleteChecklist,
  };
}

export function mapTaskWorkspaceP0(
  ctx: AuthorizedContext,
  row: TaskWorkspaceRawRow,
  extras: {
    latestComment: Parameters<typeof mapLatestComment>[0];
    pendingApprovers: number;
    checklistCompleted: number;
  },
): TaskWorkspaceP0Dto {
  const checklist = {
    total: row._count.checklistItems ?? 0,
    completed: extras.checklistCompleted,
  };

  const summary = mapTaskToSummaryItem(
    {
      ...row,
      _count: {
        subtasks: row._count.subtasks ?? 0,
        comments: row._count.comments ?? 0,
        attachments: row._count.attachments ?? 0,
      },
    },
    {
      latestComment: mapLatestComment(extras.latestComment),
      pendingApprovers: extras.pendingApprovers,
    },
  );

  const steps = buildWorkflowSteps(row);
  const currentStep = steps.find((s) => s.state === 'current');
  const originator = row.creator
    ? { id: row.creator.id, name: row.creator.name }
    : null;

  return {
    ...summary,
    workflow: {
      workflowStage: row.status,
      currentHolder: currentStep?.holder ?? null,
      awaitingActionFrom: currentStep?.holder ?? null,
      originator,
      returnPath: row.creator ? `Returns to ${row.creator.name}` : null,
      approvalState: deriveApprovalState(row),
      steps,
    },
    actions: computeTaskWorkspaceActions(ctx, row, checklist),
    checklist,
    flags: computeTaskWorkspaceFlags(row, checklist),
  };
}
