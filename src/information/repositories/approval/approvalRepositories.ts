import prisma, { NOT_SNAG_TASK } from '../../../database';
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

const byCreatedAtDesc = (
  a: { createdAt?: Date | null } | null | undefined,
  b: { createdAt?: Date | null } | null | undefined,
) => (b?.createdAt?.getTime() ?? 0) - (a?.createdAt?.getTime() ?? 0);

export class TaskApproverRepository {
  /**
   * Prisma runs a `task: { is }` filter (and a task-relation orderBy) as a $lookup over every
   * approver row, so the task side is resolved to ids up front and matched with `taskId in`.
   */
  private async scopedWhere(
    ctx: AuthorizedContext,
    scope: ApprovalScope,
    status: unknown,
  ): Promise<Record<string, unknown>> {
    const orgScope = tenantScopeFor('approval', ctx);
    const taskFilter: Record<string, unknown> = {
      status: { in: ['pending_approval', 'completed'] },
    };
    const orgId = scope === 'all' ? allScopeOrgId(ctx) ?? orgScope.organizationId : orgScope.organizationId;
    if (orgId) taskFilter.organizationId = orgId;

    const approverWhere: Record<string, unknown> = {
      ...(scope === 'me' ? { approverUserId: ctx.userId, ...orgScope } : {}),
      ...(status !== undefined ? { status } : {}),
    };

    let taskIds: string[];
    if (scope === 'me' || status === 'pending') {
      const rows = await prisma.taskApprover.findMany({
        where: approverWhere as any,
        select: { taskId: true },
      });
      const candidates = [...new Set(rows.map((r) => r.taskId))];
      taskIds = candidates.length
        ? (
            await prisma.task.findMany({
              where: { ...taskFilter, id: { in: candidates }, AND: [NOT_SNAG_TASK] } as any,
              select: { id: true },
            })
          ).map((t) => t.id)
        : [];
    } else {
      taskIds = (
        await prisma.task.findMany({ where: taskFilter as any, select: { id: true } })
      ).map((t) => t.id);
    }
    return { ...approverWhere, taskId: { in: taskIds } };
  }

  async findForUser(
    ctx: AuthorizedContext,
    options: { pendingOnly: boolean; scope?: ApprovalScope },
  ) {
    const where = await this.scopedWhere(
      ctx,
      options.scope ?? 'me',
      options.pendingOnly ? 'pending' : undefined,
    );

    const rows = await prisma.taskApprover.findMany({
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
    });
    return rows.sort((a, b) => byCreatedAtDesc(a.task, b.task));
  }

  async findHistoryForUser(
    ctx: AuthorizedContext,
    statusFilter: string | undefined,
    scope: ApprovalScope = 'me',
  ) {
    const where = await this.scopedWhere(
      ctx,
      scope,
      statusFilter && statusFilter !== 'all' ? statusFilter : { not: 'pending' },
    );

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
  /** Same id-first resolution as task approvals; `document.project` is resolved to project ids. */
  private async scopedWhere(
    ctx: AuthorizedContext,
    scope: ApprovalScope,
    statuses: string[],
    status: unknown,
  ): Promise<Record<string, unknown>> {
    const docOrg = documentApprovalOrgFilter(ctx) as { document?: { project?: { organizationId?: string } } };
    const orgId = (scope === 'all' ? allScopeOrgId(ctx) : undefined) ?? docOrg.document?.project?.organizationId;

    const documentFilter: Record<string, unknown> = { status: { in: statuses } };
    if (orgId) {
      const projects = await prisma.project.findMany({
        where: { organizationId: orgId },
        select: { id: true },
      });
      documentFilter.projectId = { in: projects.map((p) => p.id) };
    }

    const approverWhere: Record<string, unknown> = {
      ...(scope === 'me' ? { approverUserId: ctx.userId } : {}),
      ...(status !== undefined ? { status } : {}),
    };

    let documentIds: string[];
    if (scope === 'me' || status === 'pending') {
      const rows = await prisma.documentApprover.findMany({
        where: approverWhere as any,
        select: { documentId: true },
      });
      const candidates = [...new Set(rows.map((r) => r.documentId))];
      documentIds = candidates.length
        ? (
            await prisma.document.findMany({
              where: { ...documentFilter, id: { in: candidates } } as any,
              select: { id: true },
            })
          ).map((d) => d.id)
        : [];
    } else {
      documentIds = (
        await prisma.document.findMany({ where: documentFilter as any, select: { id: true } })
      ).map((d) => d.id);
    }
    return { ...approverWhere, documentId: { in: documentIds } };
  }

  async findForUser(
    ctx: AuthorizedContext,
    options: { pendingOnly: boolean; scope?: ApprovalScope },
  ) {
    const where = await this.scopedWhere(
      ctx,
      options.scope ?? 'me',
      ['submitted', 'changes_requested'],
      options.pendingOnly ? 'pending' : undefined,
    );

    const rows = await prisma.documentApprover.findMany({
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
    });
    return rows.sort((a, b) => byCreatedAtDesc(a.document, b.document));
  }

  async findHistoryForUser(
    ctx: AuthorizedContext,
    statusFilter: string | undefined,
    scope: ApprovalScope = 'me',
  ) {
    const where = await this.scopedWhere(
      ctx,
      scope,
      ['submitted', 'changes_requested', 'approved', 'rejected'],
      statusFilter && statusFilter !== 'all' ? statusFilter : { not: 'pending' },
    );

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
