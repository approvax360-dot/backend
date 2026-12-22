import { AuthorizedContext } from '../../../middleware/authorizedContext';
import {
  APPROVAL_ATTENTION_CONTRACT,
  APPROVAL_COUNT_CONTRACT,
  APPROVAL_HISTORY_CONTRACT,
  ApprovalAttentionType,
} from '../../contracts/approvalAttention.contract';
import {
  ApprovalAttentionPageDto,
  ApprovalCountDto,
  ApprovalAttentionItemDto,
  ApprovalHistoryPageDto,
} from '../../dtos/approvalAttention.dto';
import {
  mapDocumentApprovalHistoryItem,
  mapDocumentApprovalToAttentionItem,
  mapDueDateChangeHistoryItem,
  mapDueDateChangeToAttentionItem,
  mapTaskApprovalHistoryItem,
  mapTaskApprovalToAttentionItem,
  paginateAttentionItems,
  sortAttentionItems,
} from '../../mappers/approvalAttention.mapper';
import {
  ApprovalScope,
  documentApproverRepository,
  dueDateChangeRepository,
  taskApproverRepository,
} from '../../repositories/approval/approvalRepositories';
import { buildCacheKey, moduleReadCache, TAB_NS } from '../../cache/tabCache';
import { approvalBucketCountKey } from './approvalCache';

function pendingCacheKey(
  ctx: AuthorizedContext,
  limit: number,
  cursor: string | null | undefined,
  types?: ApprovalAttentionType[],
  scope: ApprovalScope = 'me',
): string {
  return buildCacheKey(
    TAB_NS.approvalsPending,
    ctx.organizationId,
    // scope=all is org-wide, so every admin shares one entry instead of per-user keys.
    scope === 'all' ? 'scope-all' : ctx.userId,
    String(limit),
    cursor ?? 'start',
    types?.join(',') ?? 'all',
  );
}

export class ApprovalAttentionProvider {
  async collectPendingItems(
    ctx: AuthorizedContext,
    types?: ApprovalAttentionType[],
    scope: ApprovalScope = 'me',
  ): Promise<ApprovalAttentionItemDto[]> {
    const includeTasks = !types?.length || types.includes('task');
    const includeDocs = !types?.length || types.includes('document');
    const includeDue = !types?.length || types.includes('due_date_change');

    const [taskApprovals, documentApprovals, dueDateChanges] = await Promise.all([
      includeTasks
        ? taskApproverRepository.findForUser(ctx, { pendingOnly: true, scope })
        : Promise.resolve([]),
      includeDocs
        ? documentApproverRepository.findForUser(ctx, { pendingOnly: true, scope })
        : Promise.resolve([]),
      includeDue ? dueDateChangeRepository.findPendingForCreator(ctx, scope) : Promise.resolve([]),
    ]);

    const items: ApprovalAttentionItemDto[] = [];
    for (const a of taskApprovals) {
      const mapped = mapTaskApprovalToAttentionItem(a, true);
      if (mapped) items.push(mapped);
    }
    for (const a of documentApprovals) {
      const mapped = mapDocumentApprovalToAttentionItem(a, true);
      if (mapped) items.push(mapped);
    }
    for (const r of dueDateChanges) {
      const mapped = mapDueDateChangeToAttentionItem(r);
      if (mapped) items.push(mapped);
    }

    return sortAttentionItems(items);
  }

  async getPending(
    ctx: AuthorizedContext,
    options: {
      limit?: number;
      cursor?: string | null;
      types?: ApprovalAttentionType[];
      scope?: ApprovalScope;
    } = {},
  ): Promise<ApprovalAttentionPageDto> {
    const limit = Math.min(
      options.limit ?? APPROVAL_ATTENTION_CONTRACT.defaultPageSize,
      APPROVAL_ATTENTION_CONTRACT.maxPageSize,
    );
    const scope = options.scope ?? 'me';

    const cacheKey = pendingCacheKey(ctx, limit, options.cursor, options.types, scope);

    // Cursor pages are not cached (unstable); first page uses Plan A/B module cache.
    if (options.cursor) {
      const all = await this.collectPendingItems(ctx, options.types, scope);
      const { page, nextCursor } = paginateAttentionItems(all, limit, options.cursor);
      return {
        items: page,
        total: all.length,
        nextCursor,
        needsAttention: all.length,
      };
    }

    return moduleReadCache.getOrLoad(
      cacheKey,
      async () => {
        const all = await this.collectPendingItems(ctx, options.types, scope);
        const { page, nextCursor } = paginateAttentionItems(all, limit, options.cursor);
        return {
          items: page,
          total: all.length,
          nextCursor,
          needsAttention: all.length,
        } satisfies ApprovalAttentionPageDto;
      },
      { route: 'approvals-pending', orgId: ctx.organizationId },
    );
  }

  async getHistory(
    ctx: AuthorizedContext,
    options: {
      status?: string;
      limit?: number;
      cursor?: string | null;
      scope?: ApprovalScope;
    } = {},
  ): Promise<ApprovalHistoryPageDto> {
    const limit = Math.min(
      options.limit ?? APPROVAL_HISTORY_CONTRACT.defaultPageSize,
      50,
    );
    const statusFilter = options.status;
    const scope = options.scope ?? 'me';

    const [taskApprovals, documentApprovals, dueDateChanges] = await Promise.all([
      taskApproverRepository.findHistoryForUser(ctx, statusFilter, scope),
      documentApproverRepository.findHistoryForUser(ctx, statusFilter, scope),
      dueDateChangeRepository.findHistoryForCreator(ctx, statusFilter, scope),
    ]);

    const items: ApprovalAttentionItemDto[] = [];
    for (const a of taskApprovals) {
      const mapped = mapTaskApprovalHistoryItem(a);
      if (mapped) {
        if (!statusFilter || statusFilter === 'all' || mapped.status === statusFilter) {
          items.push(mapped);
        }
      }
    }
    for (const a of documentApprovals) {
      const mapped = mapDocumentApprovalHistoryItem(a);
      if (mapped) {
        if (!statusFilter || statusFilter === 'all' || mapped.status === statusFilter) {
          items.push(mapped);
        }
      }
    }
    for (const r of dueDateChanges) {
      const mapped = mapDueDateChangeHistoryItem(r);
      if (mapped) items.push(mapped);
    }

    const sorted = sortAttentionItems(items);
    const { page, nextCursor } = paginateAttentionItems(sorted, limit, options.cursor);

    return {
      items: page,
      total: sorted.length,
      nextCursor,
    };
  }

  /** Map slim DTOs to legacy bucket array shape for GET /tasks/approval/bucket shim. */
  mapToLegacyItems(items: ApprovalAttentionItemDto[]): unknown[] {
    return items.map((item) => ({
      id: item.id,
      type: item.type,
      status: item.status,
      levelOrder: item.levelOrder,
      actionAt: item.actionAt,
      task:
        item.type === 'task' || item.type === 'due_date_change'
          ? {
              id: item.targetId,
              title: item.title,
              status: item.entityStatus,
              dueDate: item.dueDate,
              createdAt: item.submittedAt,
              creator: { name: item.requesterName },
            }
          : undefined,
      document:
        item.type === 'document'
          ? {
              id: item.targetId,
              title: item.title,
              status: item.entityStatus,
              createdAt: item.submittedAt,
              createdBy: { name: item.requesterName },
            }
          : undefined,
      dueDateChangeRequest:
        item.type === 'due_date_change'
          ? {
              id: item.requestId ?? item.id,
              newDueDate: item.newDueDate,
              reason: item.reason,
              requestedBy: { name: item.requesterName },
              requestedDate: item.submittedAt,
              status: item.status,
            }
          : undefined,
    }));
  }

  async getLegacyBucket(
    ctx: AuthorizedContext,
    scope: 'all' | 'pending',
  ): Promise<unknown[]> {
    if (scope === 'pending') {
      const items = await this.collectPendingItems(ctx);
      return this.mapToLegacyItems(items);
    }

    const [taskApprovals, documentApprovals, dueDateChanges] = await Promise.all([
      taskApproverRepository.findForUser(ctx, { pendingOnly: false }),
      documentApproverRepository.findForUser(ctx, { pendingOnly: false }),
      dueDateChangeRepository.findPendingForCreator(ctx),
    ]);

    const items: ApprovalAttentionItemDto[] = [];
    for (const a of taskApprovals) {
      const mapped = mapTaskApprovalToAttentionItem(a, false);
      if (mapped) items.push(mapped);
    }
    for (const a of documentApprovals) {
      const mapped = mapDocumentApprovalToAttentionItem(a, false);
      if (mapped) items.push(mapped);
    }
    for (const r of dueDateChanges) {
      const mapped = mapDueDateChangeToAttentionItem(r);
      if (mapped) items.push(mapped);
    }

    return this.mapToLegacyItems(sortAttentionItems(items));
  }
}

export class ApprovalCountProvider {
  private attentionProvider = new ApprovalAttentionProvider();

  async getCount(ctx: AuthorizedContext): Promise<ApprovalCountDto> {
    const cacheKey = approvalBucketCountKey(ctx.userId);
    const count = await moduleReadCache.getOrLoad(
      cacheKey,
      async () => {
        const items = await this.attentionProvider.collectPendingItems(ctx);
        return items.length;
      },
      { route: 'approvals-count', orgId: ctx.organizationId },
    );
    void APPROVAL_COUNT_CONTRACT.cacheTtlMs;
    return { count };
  }
}

export const approvalAttentionProvider = new ApprovalAttentionProvider();
export const approvalCountProvider = new ApprovalCountProvider();

export { invalidateApprovalBucketForUser, APPROVAL_BUCKET_TTL_MS } from './approvalCache';
