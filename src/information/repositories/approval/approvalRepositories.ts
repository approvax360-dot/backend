import prisma from '../../../database';
import { AuthorizedContext } from '../../../middleware/authorizedContext';
import { tenantScopeFor, documentApprovalOrgFilter, dueDateChangeOrgFilter } from '../../../utils/tenantScope';

export type TaskApprovalRow = Awaited<ReturnType<TaskApproverRepository['findForUser']>>[number];
export type DocumentApprovalRow = Awaited<ReturnType<DocumentApproverRepository['findForUser']>>[number];
export type DueDateChangeRow = Awaited<ReturnType<DueDateChangeRepository['findPendingForCreator']>>[number];

/** `me` = rows where the viewer is the approver; `all` = every approver in the viewer's org. */
export type ApprovalScope = 'me' | 'all';

/**
 * Org to enforce for scope=all. The V1 tenant filters can be empty, so the org is applied
 * explicitly here; super admins are not restricted.
 */
function allScopeOrgId(ctx: AuthorizedContext): string | undefined {
  if (ctx.isSuperAdmin) return undefined;
  return ctx.organizationId ?? undefined;
}

const APPROVER_LEVELS_SELECT = {
  orderBy: { levelOrder: 'asc' as const },
  select: { levelOrder: true, status: true, actionAt: true },
};

export class TaskApproverRepository {
  private baseWhere(ctx: AuthorizedContext, scope: ApprovalScope): Record<string, unknown> {
    const orgScope = tenantScopeFor('approval', ctx);
    const taskFilter: Record<string, unknown> = {
      status: { in: ['pending_approval', 'completed'] },
    };
    const orgId = scope === 'all' ? allScopeOrgId(ctx) ?? orgScope.organizationId : orgScope.organizationId;
    if (orgId) taskFilter.organizationId = orgId;
    return {
      ...(scope === 'me' ? { approverUserId: ctx.userId, ...orgScope } : {}),
      task: { is: taskFilter },
    };
  }

  async findForUser(
    ctx: AuthorizedContext,
    options: { pendingOnly: boolean; scope?: ApprovalScope },
  ) {
    const where = this.baseWhere(ctx, options.scope ?? 'me');
    if (options.pendingOnly) {
      where.status = 'pending';
    }

    return prisma.taskApprover.findMany({
      where: where as any,
      include: {
        task: {
          include: {
            creator: { select: { id: true, name: true, email: true } },
            approvers: APPROVER_LEVELS_SELECT,
          },
        },
        approver: { select: { id: true, name: true, email: true } },
      },
      orderBy: { task: { createdAt: 'desc' } },
    });
  }

  async findHistoryForUser(
    ctx: AuthorizedContext,
    statusFilter: string | undefined,
    scope: ApprovalScope = 'me',
  ) {
    const where = this.baseWhere(ctx, scope);
    if (statusFilter && statusFilter !== 'all') {
      where.status = statusFilter;
    } else {
      where.status = { not: 'pending' };
    }

    return prisma.taskApprover.findMany({
      where: where as any,
      include: {
        task: {
          include: {
            creator: { select: { id: true, name: true, email: true } },
            approvers: APPROVER_LEVELS_SELECT,
          },
        },
        approver: { select: { id: true, name: true, email: true } },
      },
      orderBy: { actionAt: 'desc' },
    });
  }
}

export class DocumentApproverRepository {
  private baseWhere(
    ctx: AuthorizedContext,
    scope: ApprovalScope,
    statuses: string[],
  ): Record<string, unknown> {
    const docOrg = documentApprovalOrgFilter(ctx);
    const documentFilter: Record<string, unknown> = {
      status: { in: statuses },
    };
    if (docOrg.document && typeof docOrg.document === 'object') {
      Object.assign(documentFilter, docOrg.document);
    }
    const orgId = scope === 'all' ? allScopeOrgId(ctx) : undefined;
    if (orgId) documentFilter.project = { organizationId: orgId };
    return {
      ...(scope === 'me' ? { approverUserId: ctx.userId } : {}),
      document: documentFilter,
    };
  }

  async findForUser(
    ctx: AuthorizedContext,
    options: { pendingOnly: boolean; scope?: ApprovalScope },
  ) {
    const where = this.baseWhere(ctx, options.scope ?? 'me', ['submitted', 'changes_requested']);
    if (options.pendingOnly) {
      where.status = 'pending';
    }

    return prisma.documentApprover.findMany({
      where: where as any,
      include: {
        document: {
          include: {
            createdBy: { select: { id: true, name: true, email: true } },
            approvers: APPROVER_LEVELS_SELECT,
          },
        },
        approver: { select: { id: true, name: true, email: true } },
      },
      orderBy: { document: { createdAt: 'desc' } },
    });
  }

  async findHistoryForUser(
    ctx: AuthorizedContext,
    statusFilter: string | undefined,
    scope: ApprovalScope = 'me',
  ) {
    const where = this.baseWhere(ctx, scope, ['submitted', 'changes_requested', 'approved', 'rejected']);
    if (statusFilter && statusFilter !== 'all') {
      where.status = statusFilter;
    } else {
      where.status = { not: 'pending' };
    }

    return prisma.documentApprover.findMany({
      where: where as any,
      include: {
        document: {
          include: {
            createdBy: { select: { id: true, name: true, email: true } },
            approvers: APPROVER_LEVELS_SELECT,
          },
        },
        approver: { select: { id: true, name: true, email: true } },
      },
      orderBy: { actionAt: 'desc' },
    });
  }
}

export class DueDateChangeRepository {
  private taskWhere(ctx: AuthorizedContext, scope: ApprovalScope): Record<string, unknown> {
    const orgFilter = dueDateChangeOrgFilter(ctx);
    const taskScope = orgFilter.task as { organizationId?: string } | undefined;
    const orgId = scope === 'all' ? allScopeOrgId(ctx) ?? taskScope?.organizationId : taskScope?.organizationId;
    return {
      is: {
        ...(scope === 'me' ? { creatorId: ctx.userId } : {}),
        ...(orgId ? { organizationId: orgId } : {}),
      },
    };
  }

  async findPendingForCreator(ctx: AuthorizedContext, scope: ApprovalScope = 'me') {
    return prisma.dueDateChangeRequest.findMany({
      where: {
        status: 'pending',
        task: this.taskWhere(ctx, scope) as any,
      },
      include: {
        task: {
          include: {
            creator: { select: { id: true, name: true, email: true } },
          },
        },
        requestedBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findHistoryForCreator(
    ctx: AuthorizedContext,
    statusFilter: string | undefined,
    scope: ApprovalScope = 'me',
  ) {
    const where: Record<string, unknown> = {
      task: this.taskWhere(ctx, scope),
    };
    if (statusFilter && statusFilter !== 'pending') {
      where.status = statusFilter;
    } else if (!statusFilter || statusFilter === 'all') {
      where.status = { not: 'pending' };
    }

    return prisma.dueDateChangeRequest.findMany({
      where: where as any,
      include: {
        task: {
          include: {
            creator: { select: { id: true, name: true, email: true } },
          },
        },
        requestedBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: { reviewedAt: 'desc' },
    });
  }
}

export const taskApproverRepository = new TaskApproverRepository();
export const documentApproverRepository = new DocumentApproverRepository();
export const dueDateChangeRepository = new DueDateChangeRepository();
