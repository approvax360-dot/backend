import { AuthRequest } from '../middleware/auth';
import { verifyOrganizationAccess } from './organizationFilter';

type TaskOrgFields = {
  id: string;
  organizationId?: string | null;
  creatorId?: string;
  creator?: { organizationId?: string | null } | null;
  department?: { organizationId?: string | null } | null;
  project?: { organizationId?: string | null } | null;
};

export function resolveTaskOrganizationId(task: TaskOrgFields): string | null {
  return (
    task.organizationId ??
    task.creator?.organizationId ??
    task.department?.organizationId ??
    task.project?.organizationId ??
    null
  );
}

export async function assertRecurringTaskOrgAccess(
  req: AuthRequest,
  task: TaskOrgFields
): Promise<{ allowed: boolean; error?: string }> {
  const taskOrgId = resolveTaskOrganizationId(task);
  const allowed = await verifyOrganizationAccess(req, taskOrgId);
  if (!allowed) {
    return { allowed: false, error: 'Access denied: Task belongs to a different organization' };
  }
  return { allowed: true };
}

export async function requireRecurringAdmin(
  req: AuthRequest
): Promise<{ allowed: boolean; isSuperAdmin: boolean; error?: string }> {
  if (req.user?.isSuperAdmin) {
    return { allowed: true, isSuperAdmin: true };
  }

  if (req.user?.role === 'admin') {
    return { allowed: true, isSuperAdmin: false };
  }

  return { allowed: false, isSuperAdmin: false, error: 'Only admins can perform this operation' };
}

/** Scope for bulk recurring ops — super-admin may pass ?allOrgs=true. */
export function recurringBulkOrgScope(req: AuthRequest): {
  organizationId: string | null;
  global: boolean;
} {
  if (req.user?.isSuperAdmin && req.query.allOrgs === 'true') {
    return { organizationId: null, global: true };
  }
  return { organizationId: req.user?.organizationId ?? null, global: false };
}
