import { AuthorizedContext } from '../../../middleware/authorizedContext';
import { AuthRequest } from '../../../middleware/auth';
import { WorkspaceFocusDto } from '../../dtos/workspaceFocus.dto';
import { countWorkspaceFocus } from '../../repositories/workspace/workspaceFocusRepository';
import {
  taskReadCache,
  workspaceFocusCacheKey,
} from '../task/taskReadCache';
import { taskFilterFingerprint } from '../task/taskFilterFingerprint';

export class WorkspaceFocusProvider {
  async getFocus(ctx: AuthorizedContext, req: AuthRequest): Promise<WorkspaceFocusDto> {
    // Keep fingerprint aligned with task summary so warmup + invalidation share keys.
    const fingerprint = taskFilterFingerprint(req);
    const cacheKey = workspaceFocusCacheKey(
      ctx.organizationId,
      ctx.userId,
      fingerprint,
    );

    return taskReadCache.getOrLoad(
      cacheKey,
      () => countWorkspaceFocus(req),
      { route: 'workspace-focus', orgId: ctx.organizationId },
    );
  }
}

export const workspaceFocusProvider = new WorkspaceFocusProvider();
