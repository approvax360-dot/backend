import {
  buildCacheKey,
  invalidateApprovalBucketForUser,
  moduleReadCache,
  TAB_NS,
} from '../../cache/tabCache';

export const APPROVAL_BUCKET_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PENDING_ATTENTION_NS = TAB_NS.approvalsPending;

export function approvalBucketCountKey(userId: string): string {
  return buildCacheKey(TAB_NS.approvalsCount, null, userId);
}

export function approvalBucketListKey(
  organizationId: string | null | undefined,
  userId: string,
  scope: 'all' | 'pending',
): string {
  return buildCacheKey(TAB_NS.approvalsList, organizationId, userId, scope);
}

export { invalidateApprovalBucketForUser, moduleReadCache, TAB_NS };
