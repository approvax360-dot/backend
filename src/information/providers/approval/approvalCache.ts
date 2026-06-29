import { cache, buildCacheKey } from '../../../utils/cacheProvider';

export const APPROVAL_BUCKET_TTL_MS = 30 * 1000;
const COUNT_NS = 'approval-bucket-count';
const LIST_NS = 'approval-bucket';
export const PENDING_ATTENTION_NS = 'approval-attention-pending';

export function approvalBucketCountKey(userId: string): string {
  return buildCacheKey(COUNT_NS, null, userId);
}

export function approvalBucketListKey(
  organizationId: string | null | undefined,
  userId: string,
  scope: 'all' | 'pending',
): string {
  return buildCacheKey(LIST_NS, organizationId, userId, scope);
}

export function invalidateApprovalBucketForUser(
  userId: string,
  organizationId: string | null | undefined,
): void {
  cache.delete(approvalBucketCountKey(userId));
  cache.deleteByPrefix(buildCacheKey(LIST_NS, organizationId, userId));
  cache.deleteByPrefix(buildCacheKey(PENDING_ATTENTION_NS, organizationId, userId));
}
