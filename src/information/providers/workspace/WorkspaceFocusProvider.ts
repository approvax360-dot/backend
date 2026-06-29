import { AuthorizedContext } from '../../../middleware/authorizedContext';
import { AuthRequest } from '../../../middleware/auth';
import { cache, buildCacheKey } from '../../../utils/cacheProvider';
import { WORKSPACE_FOCUS_CONTRACT } from '../../contracts/workspaceFocus.contract';
import { WorkspaceFocusDto } from '../../dtos/workspaceFocus.dto';
import { countWorkspaceFocus } from '../../repositories/workspace/workspaceFocusRepository';

const CACHE_NS = 'workspace-focus';

function focusCacheKey(ctx: AuthorizedContext, fingerprint: string): string {
  return buildCacheKey(CACHE_NS, ctx.organizationId, ctx.userId, fingerprint);
}

function filterFingerprint(req: AuthRequest): string {
  const q = req.query;
  return [
    q.status,
    q.assigneeId,
    q.departmentId,
    q.projectId,
    q.folderId,
    q.showOverdueOnly,
    q.showParentRecurringOnly,
    q.showChildTasksOnly,
    q.showPendingRemindersOnly,
    q.dueDateFrom,
    q.dueDateTo,
    q.search,
    q.meMode,
  ]
    .map((p) => JSON.stringify(p ?? ''))
    .join('|');
}

export class WorkspaceFocusProvider {
  async getFocus(ctx: AuthorizedContext, req: AuthRequest): Promise<WorkspaceFocusDto> {
    const fingerprint = filterFingerprint(req);
    const cacheKey = focusCacheKey(ctx, fingerprint);
    const cached = cache.get<WorkspaceFocusDto>(cacheKey);
    if (cached) return cached;

    const result = await countWorkspaceFocus(req);
    cache.set(cacheKey, result, WORKSPACE_FOCUS_CONTRACT.cacheTtlMs);
    return result;
  }
}

export const workspaceFocusProvider = new WorkspaceFocusProvider();
