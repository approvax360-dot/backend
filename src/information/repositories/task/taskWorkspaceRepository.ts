import prisma from '../../../database';
import { AuthRequest } from '../../../middleware/auth';
import { checkTaskAccess } from '../../../utils/taskAccessFilter';
import { verifyOrganizationAccess } from '../../../utils/organizationFilter';
import {
  countPendingApproversByTaskIds,
  findLatestCommentsByTaskIds,
} from './taskSummaryRepository';

const WORKSPACE_P0_SELECT = {
  id: true,
  title: true,
  status: true,
  priority: true,
  approvalType: true,
  requiresResubmission: true,
  startDate: true,
  dueDate: true,
  updatedAt: true,
  parentTaskId: true,
  creatorId: true,
  assigneeId: true,
  organizationId: true,
  creator: { select: { id: true, name: true, email: true, organizationId: true } },
  assignee: {
    select: {
      id: true,
      name: true,
      email: true,
      department: { select: { id: true, name: true } },
    },
  },
  project: { select: { id: true, name: true, color: true } },
  folder: { select: { id: true, name: true, color: true } },
  flag: { select: { id: true, name: true, color: true } },
  nodes: {
    select: {
      id: true,
      fromUser: { select: { id: true, name: true } },
      toUser: { select: { id: true, name: true } },
    },
    orderBy: { forwardedAt: 'asc' as const },
  },
  approvers: {
    select: {
      id: true,
      approverUserId: true,
      levelOrder: true,
      status: true,
      approver: { select: { id: true, name: true, email: true } },
    },
    orderBy: { levelOrder: 'asc' as const },
  },
  _count: {
    select: {
      subtasks: true,
      comments: true,
      attachments: true,
      checklistItems: true,
    },
  },
} as const;

export type TaskWorkspaceRawRow = NonNullable<
  Awaited<ReturnType<typeof findTaskWorkspaceRaw>>
>;

export async function findTaskWorkspaceRaw(taskId: string) {
  return prisma.task.findUnique({
    where: { id: taskId },
    select: WORKSPACE_P0_SELECT,
  });
}

export async function countCompletedChecklistItems(taskId: string): Promise<number> {
  return prisma.checklistItem.count({
    where: { taskId, completed: true },
  });
}

export async function loadTaskWorkspaceExtras(taskId: string) {
  const [latestComments, pendingApproversMap, checklistCompleted] = await Promise.all([
    findLatestCommentsByTaskIds([taskId]),
    countPendingApproversByTaskIds([taskId]),
    countCompletedChecklistItems(taskId),
  ]);

  return {
    latestComment: latestComments[0] ?? null,
    pendingApprovers: pendingApproversMap.get(taskId) ?? 0,
    checklistCompleted,
  };
}

export async function assertTaskWorkspaceAccess(
  req: AuthRequest,
  taskId: string,
  task: TaskWorkspaceRawRow | null,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  if (!task) {
    return { ok: false, status: 404, error: 'Task not found' };
  }

  const accessCheck = await checkTaskAccess(req, taskId);
  if (!accessCheck.hasAccess) {
    return { ok: false, status: 403, error: accessCheck.reason || 'Access denied' };
  }

  const taskOrgId =
    task.creator?.organizationId ?? task.organizationId ?? null;
  const hasOrgAccess = await verifyOrganizationAccess(req, taskOrgId);
  if (!hasOrgAccess) {
    return {
      ok: false,
      status: 403,
      error: 'Access denied: Task belongs to a different organization',
    };
  }

  return { ok: true };
}
