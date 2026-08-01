import prisma from '../../database';
import { assertPcsProjectAccess, PcsTenantError, pcsOrgFilter } from '../utils/pcsTenant';

const ALLOCATABLE_TYPES = ['work_package_instance', 'work_item', 'control_node'] as const;
const SPEND_SOURCES = ['site_report', 'supervisor_entry', 'import'] as const;

export interface CreateBudgetLineInput {
  organizationId: string;
  projectId: string;
  allocatableType: string;
  allocatableId: string;
  budgetAmount: number;
  description?: string | null;
  currency?: string;
  costCode?: string | null;
  revision?: number;
  effectiveFrom?: Date | string;
  metadata?: string | null;
  externalRef?: string | null;
  tags?: string[];
}

export interface UpdateBudgetLineInput {
  description?: string | null;
  budgetAmount?: number;
  currency?: string;
  costCode?: string | null;
  metadata?: string | null;
  externalRef?: string | null;
  tags?: string[];
}

export interface CreateActualSpendInput {
  organizationId: string;
  projectId: string;
  reportedById: string;
  amount: number;
  spendDate: Date | string;
  workfrontId: string;
  budgetLineId?: string | null;
  workPackageInstanceId?: string | null;
  description?: string | null;
  currency?: string;
  source?: string;
  metadata?: string | null;
  externalRef?: string | null;
}

function parseDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

async function assertAllocatableInProject(
  type: string,
  id: string,
  projectId: string,
  organizationId: string
) {
  if (!(ALLOCATABLE_TYPES as readonly string[]).includes(type)) {
    throw new PcsTenantError(
      `allocatableType must be one of: ${ALLOCATABLE_TYPES.join(', ')}`,
      'FORBIDDEN'
    );
  }

  if (type === 'work_package_instance') {
    const row = await prisma.pcsWorkPackageInstance.findFirst({
      where: { id, projectId, ...pcsOrgFilter(organizationId) },
    });
    if (!row) throw new PcsTenantError('Work Package instance not found', 'NOT_FOUND');
    return;
  }
  if (type === 'work_item') {
    const row = await prisma.pcsWorkItem.findFirst({
      where: { id, projectId, ...pcsOrgFilter(organizationId) },
    });
    if (!row) throw new PcsTenantError('Work Item not found', 'NOT_FOUND');
    return;
  }
  const row = await prisma.pcsControlNode.findFirst({
    where: { id, projectId, ...pcsOrgFilter(organizationId) },
  });
  if (!row) throw new PcsTenantError('Planning Unit not found', 'NOT_FOUND');
}

export async function listBudgetLines(
  projectId: string,
  organizationId: string,
  options: { allocatableType?: string; allocatableId?: string } = {}
) {
  await assertPcsProjectAccess(projectId, organizationId, { requirePcsEnabled: true });
  return prisma.pcsBudgetLine.findMany({
    where: {
      projectId,
      ...pcsOrgFilter(organizationId),
      ...(options.allocatableType && { allocatableType: options.allocatableType }),
      ...(options.allocatableId && { allocatableId: options.allocatableId }),
    },
    orderBy: [{ revision: 'desc' }, { createdAt: 'desc' }],
  });
}

export async function getBudgetLine(id: string, organizationId: string) {
  const row = await prisma.pcsBudgetLine.findFirst({
    where: { id, ...pcsOrgFilter(organizationId) },
    include: { _count: { select: { actualSpends: true } } },
  });
  if (!row) throw new PcsTenantError('Budget line not found', 'NOT_FOUND');
  return row;
}

export async function createBudgetLine(input: CreateBudgetLineInput) {
  await assertPcsProjectAccess(input.projectId, input.organizationId, { requirePcsEnabled: true });
  await assertAllocatableInProject(
    input.allocatableType,
    input.allocatableId,
    input.projectId,
    input.organizationId
  );

  if (input.budgetAmount < 0) {
    throw new PcsTenantError('budgetAmount must be non-negative', 'FORBIDDEN');
  }

  return prisma.pcsBudgetLine.create({
    data: {
      organizationId: input.organizationId,
      projectId: input.projectId,
      allocatableType: input.allocatableType,
      allocatableId: input.allocatableId,
      budgetAmount: input.budgetAmount,
      description: input.description ?? null,
      currency: input.currency ?? 'INR',
      costCode: input.costCode ?? null,
      revision: input.revision ?? 1,
      effectiveFrom: input.effectiveFrom ? parseDate(input.effectiveFrom) : new Date(),
      metadata: input.metadata ?? null,
      externalRef: input.externalRef ?? null,
      tags: input.tags ?? [],
    },
  });
}

export async function updateBudgetLine(
  id: string,
  organizationId: string,
  input: UpdateBudgetLineInput
) {
  await getBudgetLine(id, organizationId);

  if (input.budgetAmount !== undefined && input.budgetAmount < 0) {
    throw new PcsTenantError('budgetAmount must be non-negative', 'FORBIDDEN');
  }

  return prisma.pcsBudgetLine.update({
    where: { id },
    data: {
      ...(input.description !== undefined && { description: input.description }),
      ...(input.budgetAmount !== undefined && { budgetAmount: input.budgetAmount }),
      ...(input.currency !== undefined && { currency: input.currency }),
      ...(input.costCode !== undefined && { costCode: input.costCode }),
      ...(input.metadata !== undefined && { metadata: input.metadata }),
      ...(input.externalRef !== undefined && { externalRef: input.externalRef }),
      ...(input.tags !== undefined && { tags: input.tags }),
    },
  });
}

export async function deleteBudgetLine(id: string, organizationId: string) {
  const line = await getBudgetLine(id, organizationId);
  if (line._count.actualSpends > 0) {
    throw new PcsTenantError(
      'Cannot delete Budget line with recorded actual spend — revise instead',
      'FORBIDDEN'
    );
  }
  await prisma.pcsBudgetLine.delete({ where: { id } });
}

export async function listActualSpends(
  projectId: string,
  organizationId: string,
  options: {
    workfrontId?: string;
    budgetLineId?: string;
    workPackageInstanceId?: string;
  } = {}
) {
  await assertPcsProjectAccess(projectId, organizationId, { requirePcsEnabled: true });
  return prisma.pcsActualSpend.findMany({
    where: {
      projectId,
      ...pcsOrgFilter(organizationId),
      ...(options.workfrontId && { workfrontId: options.workfrontId }),
      ...(options.budgetLineId && { budgetLineId: options.budgetLineId }),
      ...(options.workPackageInstanceId && {
        workPackageInstanceId: options.workPackageInstanceId,
      }),
    },
    orderBy: [{ spendDate: 'desc' }, { createdAt: 'desc' }],
  });
}

export async function createActualSpend(input: CreateActualSpendInput) {
  await assertPcsProjectAccess(input.projectId, input.organizationId, { requirePcsEnabled: true });

  if (input.amount <= 0) {
    throw new PcsTenantError('amount must be positive', 'FORBIDDEN');
  }

  if (
    input.source &&
    !(SPEND_SOURCES as readonly string[]).includes(input.source)
  ) {
    throw new PcsTenantError(
      `source must be one of: ${SPEND_SOURCES.join(', ')}`,
      'FORBIDDEN'
    );
  }

  const workfront = await prisma.pcsWorkfront.findFirst({
    where: {
      id: input.workfrontId,
      projectId: input.projectId,
      ...pcsOrgFilter(input.organizationId),
    },
  });
  if (!workfront) {
    throw new PcsTenantError('Workfront not found (required for provenance)', 'NOT_FOUND');
  }

  if (input.budgetLineId) {
    const line = await prisma.pcsBudgetLine.findFirst({
      where: {
        id: input.budgetLineId,
        projectId: input.projectId,
        ...pcsOrgFilter(input.organizationId),
      },
    });
    if (!line) throw new PcsTenantError('Budget line not found', 'NOT_FOUND');
  }

  if (input.workPackageInstanceId) {
    const instance = await prisma.pcsWorkPackageInstance.findFirst({
      where: {
        id: input.workPackageInstanceId,
        projectId: input.projectId,
        ...pcsOrgFilter(input.organizationId),
      },
    });
    if (!instance) throw new PcsTenantError('Work Package instance not found', 'NOT_FOUND');
  }

  return prisma.pcsActualSpend.create({
    data: {
      organizationId: input.organizationId,
      projectId: input.projectId,
      reportedById: input.reportedById,
      amount: input.amount,
      spendDate: parseDate(input.spendDate),
      workfrontId: input.workfrontId,
      budgetLineId: input.budgetLineId ?? null,
      workPackageInstanceId: input.workPackageInstanceId ?? null,
      description: input.description ?? null,
      currency: input.currency ?? 'INR',
      source: input.source ?? 'site_report',
      metadata: input.metadata ?? null,
      externalRef: input.externalRef ?? null,
    },
  });
}

export async function getActualSpend(id: string, organizationId: string) {
  const row = await prisma.pcsActualSpend.findFirst({
    where: { id, ...pcsOrgFilter(organizationId) },
  });
  if (!row) throw new PcsTenantError('Actual spend record not found', 'NOT_FOUND');
  return row;
}

export async function getBudgetSummary(
  projectId: string,
  organizationId: string,
  allocatableType: string,
  allocatableId: string
) {
  await assertPcsProjectAccess(projectId, organizationId, { requirePcsEnabled: true });

  const lines = await prisma.pcsBudgetLine.findMany({
    where: {
      projectId,
      allocatableType,
      allocatableId,
      ...pcsOrgFilter(organizationId),
    },
  });

  const budgetTotal = lines.reduce((sum, l) => sum + l.budgetAmount, 0);

  const spends = await prisma.pcsActualSpend.findMany({
    where: {
      projectId,
      ...pcsOrgFilter(organizationId),
      ...(allocatableType === 'work_package_instance' && {
        workPackageInstanceId: allocatableId,
      }),
      ...(allocatableType !== 'work_package_instance' && {
        budgetLineId: { in: lines.map((l) => l.id) },
      }),
    },
  });

  const actualTotal = spends.reduce((sum, s) => sum + s.amount, 0);

  return {
    allocatableType,
    allocatableId,
    budgetTotal,
    actualTotal,
    variance: budgetTotal - actualTotal,
    budgetLineCount: lines.length,
    actualSpendCount: spends.length,
  };
}
