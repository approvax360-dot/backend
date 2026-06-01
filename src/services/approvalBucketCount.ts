import prisma from '../database';
import { isNextApprover } from '../utils/approvalUtils';

/** Pending actionable items in Approval Bucket (tasks, documents, due-date requests). */
export async function countPendingApprovalBucket(userId: string): Promise<number> {
  const [taskApprovals, documentApprovals, dueDateChangeCount] = await Promise.all([
    prisma.taskApprover.findMany({
      where: {
        approverUserId: userId,
        status: 'pending',
        task: { status: { in: ['pending_approval', 'completed'] } },
      },
      include: {
        task: {
          include: {
            approvers: {
              orderBy: { levelOrder: 'asc' },
              select: { levelOrder: true, status: true },
            },
          },
        },
      },
    }),
    prisma.documentApprover.findMany({
      where: {
        approverUserId: userId,
        status: 'pending',
        document: { status: { in: ['submitted', 'changes_requested'] } },
      },
      include: {
        document: {
          include: {
            approvers: {
              orderBy: { levelOrder: 'asc' },
              select: { levelOrder: true, status: true },
            },
          },
        },
      },
    }),
    prisma.dueDateChangeRequest.count({
      where: {
        status: 'pending',
        task: { creatorId: userId },
      },
    }),
  ]);

  const taskApprovalCount = taskApprovals.filter((approval) => {
    if (!approval.task?.approvers) return false;
    return isNextApprover(
      { levelOrder: approval.levelOrder, status: approval.status },
      approval.task.approvers.map((a) => ({ levelOrder: a.levelOrder, status: a.status }))
    );
  }).length;

  const documentApprovalCount = documentApprovals.filter((approval) => {
    if (!approval.document?.approvers) return false;
    return isNextApprover(
      { levelOrder: approval.levelOrder, status: approval.status },
      approval.document.approvers.map((a) => ({ levelOrder: a.levelOrder, status: a.status }))
    );
  }).length;

  return taskApprovalCount + documentApprovalCount + dueDateChangeCount;
}
