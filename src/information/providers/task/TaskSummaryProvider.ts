import { AuthRequest } from '../../../middleware/auth';
import { AuthorizedContext } from '../../../middleware/authorizedContext';
import { cache, buildCacheKey } from '../../../utils/cacheProvider';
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

const CACHE_NS = 'task-summary';

function summaryCacheKey(
  ctx: AuthorizedContext,
  params: TaskSummaryListParams,
  filterFingerprint: string,
): string {
  return buildCacheKey(
    CACHE_NS,
    ctx.organizationId,
    ctx.userId,
    String(params.page),
    String(params.pageSize),
    filterFingerprint,
  );
}

function filterFingerprint(req: AuthRequest): string {
  const q = req.query;
  // IMPORTANT: every query param that changes buildTaskListWhere()'s output must be
  // listed here. Omitting one causes different filters (e.g. "Due Today" vs
  // "Needs Attention" vs "This Month") to collide on the same cache key and return
  // each other's stale page-1 results/totals.
  const parts = [
    q.status,
    q.assigneeId,
    q.creatorId,
    q.projectId,
    q.folderId,
    q.departmentId,
    q.showOverdueOnly,
    q.showParentRecurringOnly,
    q.showChildTasksOnly,
    q.showPendingRemindersOnly,
    q.showNeedsAttentionOnly,
    q.showCompletedThisMonthOnly,
    q.dueDateFrom,
    q.dueDateTo,
    q.search,
    q.meMode,
  ];
  return parts.map((p) => JSON.stringify(p ?? '')).join('|');
}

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
    const fingerprint = filterFingerprint(req);

    const cacheKey = summaryCacheKey(ctx, { page, pageSize }, fingerprint);
    if (page === 1) {
      const cached = cache.get<TaskSummaryPageDto>(cacheKey);
      if (cached) return cached;
    }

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

    const result: TaskSummaryPageDto = {
      items,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize) || 0,
      nextCursor: null,
    };

    if (page === 1) {
      cache.set(cacheKey, result, TASK_SUMMARY_CONTRACT.cacheTtlMs);
    }

    return result;
  }
}

export const taskSummaryProvider = new TaskSummaryProvider();
