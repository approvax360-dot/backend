import { AuthorizedContext } from '../middleware/authorizedContext';
import { approvalCountProvider } from '../information/providers/approval/ApprovalAttentionProvider';
import {
  APPROVAL_BUCKET_TTL_MS,
  approvalBucketCountKey,
  approvalBucketListKey,
  invalidateApprovalBucketForUser,
} from '../information/providers/approval/approvalCache';

export {
  APPROVAL_BUCKET_TTL_MS,
  approvalBucketCountKey,
  approvalBucketListKey,
  invalidateApprovalBucketForUser,
};

function minimalContext(userId: string, organizationId?: string | null): AuthorizedContext {
  return {
    userId,
    organizationId: organizationId ?? null,
    role: '',
    isSuperAdmin: false,
    email: '',
    name: '',
  };
}

/** Pending actionable count — delegates to ApprovalCountProvider. */
export async function countPendingApprovalBucket(
  userId: string,
  organizationId?: string | null,
): Promise<number> {
  const { count } = await approvalCountProvider.getCount(minimalContext(userId, organizationId));
  return count;
}
