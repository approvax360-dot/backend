import { isNextApprover } from '../../utils/approvalUtils';
import { ApprovalAttentionItemDto } from '../dtos/approvalAttention.dto';
import {
  DocumentApprovalRow,
  DueDateChangeRow,
  TaskApprovalRow,
} from '../repositories/approval/approvalRepositories';

function approvalStepLabel(
  levelOrder: number,
  approvers: Array<{ levelOrder: number; status: string }>,
): string {
  const total = approvers.length;
  if (total === 0) return `Level ${levelOrder}`;
  return `${levelOrder} of ${total}`;
}

/** Turn start = latest action by an earlier level; level 1 (or no prior action) uses submission time. */
function waitingSinceFor(
  levelOrder: number,
  approvers: Array<{ levelOrder: number; actionAt?: Date | null }>,
  fallback: Date,
): string {
  let latest: Date | null = null;
  for (const a of approvers) {
    if (a.levelOrder >= levelOrder || !a.actionAt) continue;
    if (!latest || a.actionAt > latest) latest = a.actionAt;
  }
  return (latest ?? fallback).toISOString();
}

export function mapTaskApprovalToAttentionItem(
  approval: TaskApprovalRow,
  pendingOnly: boolean,
): ApprovalAttentionItemDto | null {
  if (!approval.task) return null;
  const approvers = approval.task.approvers ?? [];
  const canActNow = isNextApprover(
    { levelOrder: approval.levelOrder, status: approval.status },
    approvers.map((a) => ({ levelOrder: a.levelOrder, status: a.status })),
  );
  const isPending = pendingOnly ? approval.status === 'pending' : true;
  if (!canActNow || !isPending) return null;

  const task = approval.task;
  return {
    id: approval.id,
    type: 'task',
    status: approval.status,
    title: task.title,
    requesterName: task.creator?.name ?? 'Unknown',
    submittedAt: task.createdAt.toISOString(),
    approvalStep: approvalStepLabel(approval.levelOrder, approvers),
    canActNow: true,
    levelOrder: approval.levelOrder,
    actionAt: approval.actionAt?.toISOString() ?? null,
    dueDate: task.dueDate?.toISOString() ?? null,
    targetUrl: `/tasks/${task.id}`,
    targetId: task.id,
    entityStatus: task.status,
    approverId: approval.approver?.id ?? approval.approverUserId,
    approverName: approval.approver?.name ?? null,
    waitingSince: waitingSinceFor(approval.levelOrder, approvers, task.updatedAt ?? task.createdAt),
  };
}

export function mapDocumentApprovalToAttentionItem(
  approval: DocumentApprovalRow,
  pendingOnly: boolean,
): ApprovalAttentionItemDto | null {
  if (!approval.document) return null;
  const approvers = approval.document.approvers ?? [];
  const canActNow = isNextApprover(
    { levelOrder: approval.levelOrder, status: approval.status },
    approvers.map((a) => ({ levelOrder: a.levelOrder, status: a.status })),
  );
  const isPending = pendingOnly ? approval.status === 'pending' : true;
  if (!canActNow || !isPending) return null;

  const doc = approval.document;
  return {
    id: approval.id,
    type: 'document',
    status: approval.status,
    title: doc.title,
    requesterName: doc.createdBy?.name ?? 'Unknown',
    submittedAt: doc.createdAt.toISOString(),
    approvalStep: approvalStepLabel(approval.levelOrder, approvers),
    canActNow: true,
    levelOrder: approval.levelOrder,
    actionAt: approval.actionAt?.toISOString() ?? null,
    dueDate: null,
    targetUrl: `/documents/${doc.id}`,
    targetId: doc.id,
    entityStatus: doc.status,
    approverId: approval.approver?.id ?? approval.approverUserId,
    approverName: approval.approver?.name ?? null,
    waitingSince: waitingSinceFor(approval.levelOrder, approvers, doc.updatedAt ?? doc.createdAt),
  };
}

export function mapDueDateChangeToAttentionItem(
  request: DueDateChangeRow,
): ApprovalAttentionItemDto | null {
  if (!request.task?.id) return null;
  const task = request.task;
  return {
    id: request.id,
    type: 'due_date_change',
    status: request.status,
    title: task.title,
    requesterName: request.requestedBy?.name ?? 'Unknown',
    submittedAt: request.requestedDate.toISOString(),
    approvalStep: null,
    canActNow: true,
    levelOrder: null,
    actionAt: request.reviewedAt?.toISOString() ?? null,
    dueDate: task.dueDate?.toISOString() ?? null,
    targetUrl: `/tasks/${task.id}`,
    targetId: task.id,
    requestId: request.id,
    entityStatus: task.status,
    currentDueDate: task.dueDate?.toISOString() ?? null,
    newDueDate: request.newDueDate.toISOString(),
    reason: request.reason,
    approverId: task.creator?.id ?? task.creatorId,
    approverName: task.creator?.name ?? null,
    waitingSince: request.requestedDate.toISOString(),
  };
}

/** History mappers — include non-actionable rows. */
export function mapTaskApprovalHistoryItem(approval: TaskApprovalRow): ApprovalAttentionItemDto | null {
  if (!approval.task) return null;
  const approvers = approval.task.approvers ?? [];
  return {
    id: approval.id,
    type: 'task',
    status: approval.status,
    title: approval.task.title,
    requesterName: approval.task.creator?.name ?? 'Unknown',
    submittedAt: approval.task.createdAt.toISOString(),
    approvalStep: approvalStepLabel(approval.levelOrder, approvers),
    canActNow: false,
    levelOrder: approval.levelOrder,
    actionAt: approval.actionAt?.toISOString() ?? null,
    dueDate: approval.task.dueDate?.toISOString() ?? null,
    targetUrl: `/tasks/${approval.task.id}`,
    targetId: approval.task.id,
    entityStatus: approval.task.status,
    approverId: approval.approver?.id ?? approval.approverUserId,
    approverName: approval.approver?.name ?? null,
  };
}

export function mapDocumentApprovalHistoryItem(
  approval: DocumentApprovalRow,
): ApprovalAttentionItemDto | null {
  if (!approval.document) return null;
  const approvers = approval.document.approvers ?? [];
  return {
    id: approval.id,
    type: 'document',
    status: approval.status,
    title: approval.document.title,
    requesterName: approval.document.createdBy?.name ?? 'Unknown',
    submittedAt: approval.document.createdAt.toISOString(),
    approvalStep: approvalStepLabel(approval.levelOrder, approvers),
    canActNow: false,
    levelOrder: approval.levelOrder,
    actionAt: approval.actionAt?.toISOString() ?? null,
    dueDate: null,
    targetUrl: `/documents/${approval.document.id}`,
    targetId: approval.document.id,
    entityStatus: approval.document.status,
    approverId: approval.approver?.id ?? approval.approverUserId,
    approverName: approval.approver?.name ?? null,
  };
}

export function mapDueDateChangeHistoryItem(request: DueDateChangeRow): ApprovalAttentionItemDto | null {
  if (!request.task?.id) return null;
  return {
    id: request.id,
    type: 'due_date_change',
    status: request.status,
    title: request.task.title,
    requesterName: request.requestedBy?.name ?? 'Unknown',
    submittedAt: request.requestedDate.toISOString(),
    approvalStep: null,
    canActNow: false,
    levelOrder: null,
    actionAt: request.reviewedAt?.toISOString() ?? null,
    dueDate: request.task.dueDate?.toISOString() ?? null,
    targetUrl: `/tasks/${request.task.id}`,
    targetId: request.task.id,
    requestId: request.id,
    entityStatus: request.task.status,
    currentDueDate: request.task.dueDate?.toISOString() ?? null,
    newDueDate: request.newDueDate.toISOString(),
    reason: request.reason,
    approverId: request.task.creator?.id ?? request.task.creatorId,
    approverName: request.task.creator?.name ?? null,
  };
}

export function sortAttentionItems(items: ApprovalAttentionItemDto[]): ApprovalAttentionItemDto[] {
  return [...items].sort(
    (a, b) => new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime(),
  );
}

export function encodeCursor(submittedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ submittedAt, id }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): { submittedAt: string; id: string } | null {
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function paginateAttentionItems(
  items: ApprovalAttentionItemDto[],
  limit: number,
  cursor?: string | null,
): { page: ApprovalAttentionItemDto[]; nextCursor: string | null } {
  let startIndex = 0;
  if (cursor) {
    const decoded = decodeCursor(cursor);
    if (decoded) {
      const idx = items.findIndex(
        (i) => i.submittedAt === decoded.submittedAt && i.id === decoded.id,
      );
      if (idx >= 0) startIndex = idx + 1;
    }
  }
  const page = items.slice(startIndex, startIndex + limit);
  const last = page[page.length - 1];
  const nextCursor =
    startIndex + limit < items.length && last
      ? encodeCursor(last.submittedAt, last.id)
      : null;
  return { page, nextCursor };
}
