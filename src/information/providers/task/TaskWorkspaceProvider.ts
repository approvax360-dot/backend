import { AuthRequest } from '../../../middleware/auth';
import { AuthorizedContext } from '../../../middleware/authorizedContext';
import { TaskWorkspaceP0Dto } from '../../dtos/taskWorkspace.dto';
import { mapTaskWorkspaceP0 } from '../../mappers/taskWorkspace.mapper';
import {
  assertTaskWorkspaceAccess,
  findTaskWorkspaceRaw,
  loadTaskWorkspaceExtras,
} from '../../repositories/task/taskWorkspaceRepository';
import { authorizeTask } from '../../../access/taskAccess';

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
    const [editDecision, deleteDecision] = await Promise.all([
      authorizeTask(ctx, taskId, 'edit'),
      authorizeTask(ctx, taskId, 'delete'),
    ]);
    const dto = mapTaskWorkspaceP0(ctx, row!, extras);
    dto.actions.canEdit = editDecision.allowed;
    dto.actions.canDelete = deleteDecision.allowed;
    return dto;
  }
}

export const taskWorkspaceProvider = new TaskWorkspaceProvider();
