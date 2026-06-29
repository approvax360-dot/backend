import prisma from '../../../database';
import { AuthorizedContext } from '../../../middleware/authorizedContext';
import { tenantScopeFor, documentApprovalOrgFilter, dueDateChangeOrgFilter } from '../../../utils/tenantScope';

export type TaskApprovalRow = Awaited<ReturnType<TaskApproverRepository['findForUser']>>[number];
export type DocumentApprovalRow = Awaited<ReturnType<DocumentApproverRepository['findForUser']>>[number];
export type DueDateChangeRow = Awaited<ReturnType<DueDateChangeRepository['findPendingForCreator']>>[number];

export class TaskApproverRepository {
  async findForUser(
    ctx: AuthorizedContext,
    options: { pendingOnly: boolean },
  ) {
    const orgScope = tenantScopeFor('approval', ctx);
    const where: Record<string, unknown> = {
      approverUserId: ctx.userId,
      ...orgScope,
      task: {
        status: { in: ['pending_approval', 'completed'] },
        ...(orgScope.organizationId ? { organizationId: orgScope.organizationId } : {}),
      },
    };
    if (options.pendingOnly) {
      where.status = 'pending';
    }

    return prisma.taskApprover.findMany({
      where: where as any,
      include: {
        task: {
          include: {
            creator: { select: { id: true, name: true, email: true } },
            approvers: {
              orderBy: { levelOrder: 'asc' },
              select: { levelOrder: true, status: true },
            },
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
  ) {
    const orgScope = tenantScopeFor('approval', ctx);
    const where: Record<string, unknown> = {
      approverUserId: ctx.userId,
      ...orgScope,
      task: {
        status: { in: ['pending_approval', 'completed'] },
        ...(orgScope.organizationId ? { organizationId: orgScope.organizationId } : {}),
      },
    };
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
            approvers: {
              orderBy: { levelOrder: 'asc' },
              select: { levelOrder: true, status: true },
            },
          },
        },
        approver: { select: { id: true, name: true, email: true } },
      },
      orderBy: { actionAt: 'desc' },
    });
  }
}

export class DocumentApproverRepository {
  async findForUser(
    ctx: AuthorizedContext,
    options: { pendingOnly: boolean },
  ) {
    const docOrg = documentApprovalOrgFilter(ctx);
    const documentFilter: Record<string, unknown> = {
      status: { in: ['submitted', 'changes_requested'] },
    };
    if (docOrg.document && typeof docOrg.document === 'object') {
      Object.assign(documentFilter, docOrg.document);
    }
    const where: Record<string, unknown> = {
      approverUserId: ctx.userId,
      document: documentFilter,
    };
    if (options.pendingOnly) {
      where.status = 'pending';
    }

    return prisma.documentApprover.findMany({
      where: where as any,
      include: {
        document: {
          include: {
            createdBy: { select: { id: true, name: true, email: true } },
            approvers: {
              orderBy: { levelOrder: 'asc' },
              select: { levelOrder: true, status: true },
            },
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
  ) {
    const docOrg = documentApprovalOrgFilter(ctx);
    const documentFilter: Record<string, unknown> = {
      status: { in: ['submitted', 'changes_requested', 'approved', 'rejected'] },
    };
    if (docOrg.document && typeof docOrg.document === 'object') {
      Object.assign(documentFilter, docOrg.document);
    }
    const where: Record<string, unknown> = {
      approverUserId: ctx.userId,
      document: documentFilter,
    };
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
            approvers: {
              orderBy: { levelOrder: 'asc' },
              select: { levelOrder: true, status: true },
            },
          },
        },
        approver: { select: { id: true, name: true, email: true } },
      },
      orderBy: { actionAt: 'desc' },
    });
  }
}

export class DueDateChangeRepository {
  async findPendingForCreator(ctx: AuthorizedContext) {
    const orgFilter = dueDateChangeOrgFilter(ctx);
    return prisma.dueDateChangeRequest.findMany({
      where: {
        status: 'pending',
        task: {
          creatorId: ctx.userId,
          ...(orgFilter.task as object | undefined),
        },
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

  async findHistoryForCreator(ctx: AuthorizedContext, statusFilter: string | undefined) {
    const orgFilter = dueDateChangeOrgFilter(ctx);
    const where: Record<string, unknown> = {
      task: {
        creatorId: ctx.userId,
        ...(orgFilter.task as object | undefined),
      },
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
