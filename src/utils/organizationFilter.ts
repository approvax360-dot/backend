import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { buildCacheKey, moduleReadCache, SHORT_TTL_MS, TAB_NS } from '../information/cache/tabCache';

/**
 * Get the user's organization ID from the request
 * Super admins return null (to allow cross-org access if needed)
 */
export const getUserOrganizationId = (req: AuthRequest): string | null => {
  // Super admins can access all organizations (return null to skip filtering)
  if (req.user?.isSuperAdmin) {
    return null; // Super admins see all data
  }
  return req.user?.organizationId || null;
};

/**
 * Build organization filter for Prisma queries
 * Returns empty object if user is super admin (no filter) or organizationId is null
 */
export const buildOrganizationFilter = (req: AuthRequest): { organizationId?: string } => {
  const orgId = getUserOrganizationId(req);
  if (!orgId) {
    return {}; // No filter for super admins or users without org
  }
  return { organizationId: orgId };
};

/**
 * Get all user IDs in the same organization
 * Useful for filtering tasks, notifications, etc. by related users
 */
export const getOrganizationUserIds = async (req: AuthRequest): Promise<string[]> => {
  const orgId = getUserOrganizationId(req);
  if (!orgId) {
    // Super admin or no org - return empty array (will need special handling)
    return [];
  }
  
  const ids = await moduleReadCache.getOrLoad(
    buildCacheKey(TAB_NS.orgUserIds, orgId),
    async () => {
      const users = await prisma.user.findMany({
        where: { organizationId: orgId },
        select: { id: true },
      });
      return users.map((u) => u.id);
    },
    { route: 'org-user-ids', orgId },
    SHORT_TTL_MS,
  );
  return [...ids];
};

/**
 * Build task filter that includes tasks from users in the same organization
 * Since Task model doesn't have direct organizationId, we filter via related entities
 */
export const buildTaskOrganizationFilter = async (req: AuthRequest): Promise<any> => {
  const orgId = getUserOrganizationId(req);
  
  if (!orgId) {
    // Super admin - no filter
    return {};
  }
  
  // Filter tasks by:
  // 1. Tasks created by users in the same organization
  // 2. Tasks assigned to users in the same organization
  // 3. Tasks with departments in the same organization
  // 4. Tasks in projects in the same organization
  return {
    OR: [
      { creator: { organizationId: orgId } },
      { assignee: { organizationId: orgId } },
      { department: { organizationId: orgId } },
      { project: { organizationId: orgId } },
    ],
  };
};

/**
 * NEW (Track B) task org filter — direct equality on Task.organizationId.
 *
 * Replaces the legacy OR-across-relations filter (buildTaskOrganizationFilter)
 * once the column is backfilled, validated and the flag is flipped.
 *
 * CRITICAL (release note #3): this MUST preserve the super-admin bypass. The
 * legacy filter returns {} (no filter) when getUserOrganizationId is null —
 * which is true for super admins AND for users with no org. The new path keeps
 * exactly that behavior so cross-org admin views don't break.
 */
export const buildTaskOrganizationFilterV2 = (req: AuthRequest): { organizationId?: string } => {
  const orgId = getUserOrganizationId(req);
  if (!orgId) {
    return {}; // super admin (or no org) → no filter, same as legacy
  }
  return { organizationId: orgId };
};

/**
 * Verify that a resource belongs to the user's organization
 * Returns true if user is super admin or resource belongs to user's org
 */
export const verifyOrganizationAccess = async (
  req: AuthRequest,
  resourceOrganizationId: string | null | undefined
): Promise<boolean> => {
  // Super admins have access to everything
  if (req.user?.isSuperAdmin) {
    return true;
  }
  
  const userOrgId = getUserOrganizationId(req);
  
  // If user has no organization, deny access
  if (!userOrgId) {
    return false;
  }
  
  // If resource has no organization, deny access (shouldn't happen in production)
  if (!resourceOrganizationId) {
    return false;
  }
  
  // Check if resource belongs to user's organization
  return resourceOrganizationId === userOrgId;
};








