import { AuthRequest } from '../middleware/auth';
import { buildAuthorizedContext } from '../middleware/authorizedContext';
import { authorizeTask, buildTaskAccessWhere } from '../access/taskAccess';

/**
 * Builds task access filter based on user role
 * - Admin: sees all tasks
 * - HOD: sees tasks in their department and tasks their team is working on
 * - Other roles: sees only tasks they created, are assigned to, or need to approve
 */
export const buildTaskAccessFilter = async (req: AuthRequest): Promise<any> => {
  return buildTaskAccessWhere(buildAuthorizedContext(req));
};

/**
 * Checks if user has access to a specific task
 */
export const checkTaskAccess = async (
  req: AuthRequest,
  taskId: string
): Promise<{ hasAccess: boolean; reason?: string }> => {
  const decision = await authorizeTask(buildAuthorizedContext(req), taskId, 'view');
  return decision.allowed
    ? { hasAccess: true }
    : { hasAccess: false, reason: decision.reason };
};


