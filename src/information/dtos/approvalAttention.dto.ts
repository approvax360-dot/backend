import { ApprovalAttentionType, ApprovalFilterStatus } from '../contracts/approvalAttention.contract';

/** P0 — one actionable approval card (Approval Bucket pending). */
export interface ApprovalAttentionItemDto {
  id: string;
  type: ApprovalAttentionType;
  status: ApprovalFilterStatus | string;
  title: string;
  requesterName: string;
  submittedAt: string;
  approvalStep: string | null;
  canActNow: boolean;
  levelOrder: number | null;
  actionAt: string | null;
  dueDate: string | null;
  targetUrl: string;
  /** Entity id for approve/reject actions (task or document id). */
  targetId: string;
  /** Due-date change request id when type is due_date_change. */
  requestId?: string;
  entityStatus?: string | null;
  currentDueDate?: string | null;
  newDueDate?: string | null;
  reason?: string | null;
}

export interface ApprovalAttentionPageDto {
  items: ApprovalAttentionItemDto[];
  total: number;
  nextCursor: string | null;
  needsAttention: number;
}

export interface ApprovalHistoryPageDto {
  items: ApprovalAttentionItemDto[];
  total: number;
  nextCursor: string | null;
}

export interface ApprovalCountDto {
  count: number;
}
