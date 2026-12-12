import { AuthRequest } from '../../../middleware/auth';
import { AuthorizedContext } from '../../../middleware/authorizedContext';
import { TASK_SUMMARY_CONTRACT } from '../../contracts/taskSummary.contract';
import { TaskSummaryPageDto } from '../../dtos/taskSummary.dto';
import {
  mapLatestComment,
  mapTaskToSummaryItem,
  sortByDueDateAttention,
} from '../../mappers/taskSummary.mapper';
import {
  countPendingApproversByTaskIds,
  findLatestCommentsByTaskIds,
  findTaskSummaryPage,
  TaskSummaryListParams,
} from '../../repositories/task/taskSummaryRepository';
import { buildTaskCapabilityMap } from '../../../access/taskAccess';
import {
  taskReadCache,
  taskSummaryCacheKey,
  workspaceFocusCacheKey,
} from './taskReadCache';
import { taskFilterFingerprint } from './taskFilterFingerprint';
import { countWorkspaceFocus } from '../../repositories/workspace/workspaceFocusRepository';
import { WorkspaceFocusDto } from '../../dtos/workspaceFocus.dto';

export class TaskSummaryProvider {
  async getPage(
    ctx: AuthorizedContext,
    req: AuthRequest,
    params: TaskSummaryListParams,
  ): Promise<TaskSummaryPageDto> {
    const pageSize = Math.min(
      params.pageSize || TASK_SUMMARY_CONTRACT.defaultPageSize,
      TASK_SUMMARY_CONTRACT.maxPageSize,
    );
    const page = Math.max(1, params.page);
    const fingerprint = taskFilterFingerprint(req);
    const cacheKey = taskSummaryCacheKey(
      ctx.organizationId,
      ctx.userId,
      page,
      pageSize,
      fingerprint,
    );

    const wasCold = !taskReadCache.has(cacheKey);

    const result = await taskReadCache.getOrLoad(
      cacheKey,
      () => this.loadPage(ctx, req, { page, pageSize }),
      { route: 'task-summary', orgId: ctx.organizationId },
    );

    // Plan B warmup: on cold miss for page 1, also warm matching focus cards
    // so the next workspace paint is cache-hit for both list + cards.
    if (wasCold && page === 1) {
      void this.warmFocusIfNeeded(ctx, req, fingerprint);
    }

    return result;
  }

  private async loadPage(
    ctx: AuthorizedContext,
    req: AuthRequest,
    params: { page: number; pageSize: number },
  ): Promise<TaskSummaryPageDto> {
    const { page, pageSize } = params;
    const { rows, total } = await findTaskSummaryPage(req, { page, pageSize });
    const taskIds = rows.map((r) => r.id);

    const [latestComments, pendingApproversMap, capabilityMap] = await Promise.all([
      findLatestCommentsByTaskIds(taskIds),
      countPendingApproversByTaskIds(taskIds),
      buildTaskCapabilityMap(ctx, rows),
    ]);

    const latestByTaskId = new Map(latestComments.map((c) => [c.taskId, c]));

    const items = sortByDueDateAttention(
      rows.map((row) =>
        mapTaskToSummaryItem(row, {
          latestComment: mapLatestComment(latestByTaskId.get(row.id)),
          pendingApprovers: pendingApproversMap.get(row.id) ?? 0,
          permissions: capabilityMap.get(row.id),
        }),
      ),
    );

    return {
      items,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize) || 0,
      nextCursor: null,
    };
  }

  private async warmFocusIfNeeded(
    ctx: AuthorizedContext,
    req: AuthRequest,
    fingerprint: string,
  ): Promise<void> {
    const focusKey = workspaceFocusCacheKey(
      ctx.organizationId,
      ctx.userId,
      fingerprint,
    );
    if (taskReadCache.has(focusKey)) return;
    try {
      await taskReadCache.getOrLoad<WorkspaceFocusDto>(
        focusKey,
        () => countWorkspaceFocus(req),
        { route: 'workspace-focus:warmup', orgId: ctx.organizationId },
      );
    } catch (err: any) {
      console.warn(
        '[task-cache] focus warmup failed:',
        err?.message || err,
      );
    }
  }
}

export const taskSummaryProvider = new TaskSummaryProvider();
