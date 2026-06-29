import { AuthRequest } from '../../../middleware/auth';
import { AuthorizedContext } from '../../../middleware/authorizedContext';
import { TaskWorkspaceP0Dto } from '../../dtos/taskWorkspace.dto';
import { mapTaskWorkspaceP0 } from '../../mappers/taskWorkspace.mapper';
import {
  assertTaskWorkspaceAccess,
  findTaskWorkspaceRaw,
  loadTaskWorkspaceExtras,
} from '../../repositories/task/taskWorkspaceRepository';

export class TaskWorkspaceProvider {
  async getP0(
    ctx: AuthorizedContext,
    req: AuthRequest,
    taskId: string,
  ): Promise<TaskWorkspaceP0Dto | { error: string; status: number }> {
    const row = await findTaskWorkspaceRaw(taskId);
    const access = await assertTaskWorkspaceAccess(req, taskId, row);
    if (!access.ok) {
      return { error: access.error, status: access.status };
    }

    const extras = await loadTaskWorkspaceExtras(taskId);
    return mapTaskWorkspaceP0(ctx, row!, extras);
  }
}

export const taskWorkspaceProvider = new TaskWorkspaceProvider();
