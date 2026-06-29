import prisma from '../database';
import { isNextApprover } from '../utils/approvalUtils';
import { cache, buildCacheKey } from '../utils/cacheProvider';

/**
 * Approval Bucket caching (DATA_ACCESS_STANDARDS §8/§9).
 *
 * The bucket is an expensive multi-collection aggregation that runs on every
 * dashboard load and badge refresh. We cache both the count and the full list
 * with a short TTL, keyed by org + user so it stays tenant-isolated. Because the
 * bucket is action-sensitive (an approver expects an item to disappear the
 * instant they action it), call `invalidateApprovalBucketForUser` whenever the
 * acting user changes approval state; downstream approvers refresh within the
 * TTL window.
 */
export const APPROVAL_BUCKET_TTL_MS = 30 * 1000;
const COUNT_NS = 'approval-bucket-count';
const LIST_NS = 'approval-bucket';

/** Cache key for the numeric pending count (user is globally unique, so no org needed). */
export function approvalBucketCountKey(userId: string): string {
  return buildCacheKey(COUNT_NS, null, userId);
}

/** Cache key for the full bucket list, scoped per org + user + view ('all' | 'pending'). */
export function approvalBucketListKey(
  organizationId: string | null | undefined,
  userId: string,
  scope: 'all' | 'pending',
): string {
  return buildCacheKey(LIST_NS, organizationId, userId, scope);
}

/** Drop every cached bucket artifact for a user so their next read is fresh. */
export function invalidateApprovalBucketForUser(
  userId: string,
  organizationId: string | null | undefined,
): void {
  cache.delete(approvalBucketCountKey(userId));
  // Removes both 'all' and 'pending' list variants in one shot.
  cache.deleteByPrefix(buildCacheKey(LIST_NS, organizationId, userId));
}

/** Pending actionable items in Approval Bucket (tasks, documents, due-date requests). */
export async function countPendingApprovalBucket(userId: string): Promise<number> {
  const cacheKey = approvalBucketCountKey(userId);
  const cached = cache.get<number>(cacheKey);
  if (cached !== undefined) return cached;

  const count = await computePendingApprovalBucketCount(userId);
  cache.set(cacheKey, count, APPROVAL_BUCKET_TTL_MS);
  return count;
}

async function computePendingApprovalBucketCount(userId: string): Promise<number> {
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
