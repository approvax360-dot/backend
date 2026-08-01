import prisma from '../../database';
import {
  computeReadinessState,
  evaluateTransition,
  isValidLifecycleStatus,
  logTransitionRejection,
} from './lifecycleEngine';
import { evaluateDependencies } from './dependencyEngine';
import { LifecycleTransitionContext, PcsLifecycleStatus } from '../types';
import { assertPcsProjectAccess, PcsTenantError, pcsOrgFilter } from '../utils/pcsTenant';

export interface CreateWorkPackageInput {
  organizationId: string;
  code: string;
  name: string;
  categoryId?: string | null;
  description?: string;
  defaultDurationDays?: number;
  defaultOwnerRole?: string;
  defaultBudgetAmount?: number;
  checklistSchema?: string;
  metadata?: string;
  libraryStatus?: string;
  externalRef?: string;
  tags?: string[];
}

export interface UpdateWorkPackageInput {
  name?: string;
  code?: string;
  categoryId?: string | null;
  description?: string | null;
  defaultDurationDays?: number | null;
  defaultOwnerRole?: string | null;
  defaultBudgetAmount?: number | null;
  checklistSchema?: string | null;
  metadata?: string | null;
  libraryStatus?: string;
  externalRef?: string | null;
  tags?: string[];
}

export interface CreateWorkPackageInstanceInput {
  organizationId: string;
  projectId: string;
  workPackageId: string;
  instanceCode: string;
  name: string;
  controlNodeId?: string | null;
  plannedStart?: Date | string | null;
  plannedFinish?: Date | string | null;
  metadata?: string;
  externalRef?: string;
  tags?: string[];
}

export interface UpdateWorkPackageInstanceInput {
  name?: string;
  instanceCode?: string;
  controlNodeId?: string | null;
  plannedStart?: Date | string | null;
  plannedFinish?: Date | string | null;
  actualStart?: Date | string | null;
  actualFinish?: Date | string | null;
  metadata?: string | null;
  externalRef?: string | null;
  tags?: string[];
}

export interface TransitionWorkPackageInstanceInput {
  toStatus: PcsLifecycleStatus;
  hasStartSignal?: boolean;
  hasReviewerSignOff?: boolean;
  isAdminRollback?: boolean;
  rollbackReason?: string;
  completionThreshold?: number;
}

const LIBRARY_STATUSES = ['draft', 'active', 'archived'] as const;

function parseDate(value: Date | string | null | undefined): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return value instanceof Date ? value : new Date(value);
}

async function validateCategory(categoryId: string, organizationId: string) {
  const category = await prisma.pcsWorkPackageCategory.findFirst({
    where: { id: categoryId, ...pcsOrgFilter(organizationId) },
  });
  if (!category) {
    throw new PcsTenantError('Work Package category not found', 'NOT_FOUND');
  }
  return category;
}

export async function listWorkPackages(organizationId: string) {
  return prisma.pcsWorkPackage.findMany({
    where: pcsOrgFilter(organizationId),
    include: { category: true },
    orderBy: [{ name: 'asc' }],
  });
}

export async function getWorkPackage(id: string, organizationId: string) {
  const row = await prisma.pcsWorkPackage.findFirst({
    where: { id, ...pcsOrgFilter(organizationId) },
    include: { category: true },
  });
  if (!row) {
    throw new PcsTenantError('Work Package not found', 'NOT_FOUND');
  }
  return row;
}

export async function createWorkPackage(input: CreateWorkPackageInput) {
  const code = input.code.trim();
  const name = input.name.trim();
  if (!code || !name) {
    throw new PcsTenantError('Code and name are required', 'FORBIDDEN');
  }

  if (input.libraryStatus && !LIBRARY_STATUSES.includes(input.libraryStatus as (typeof LIBRARY_STATUSES)[number])) {
    throw new PcsTenantError(`libraryStatus must be one of: ${LIBRARY_STATUSES.join(', ')}`, 'FORBIDDEN');
  }

  if (input.categoryId) {
    await validateCategory(input.categoryId, input.organizationId);
  }

  const existing = await prisma.pcsWorkPackage.findFirst({
    where: { organizationId: input.organizationId, code },
  });
  if (existing) {
    throw new PcsTenantError(`Work Package code "${code}" already exists`, 'FORBIDDEN');
  }

  return prisma.pcsWorkPackage.create({
    data: {
      organizationId: input.organizationId,
      code,
      name,
      categoryId: input.categoryId ?? null,
      description: input.description ?? null,
      defaultDurationDays: input.defaultDurationDays ?? null,
      defaultOwnerRole: input.defaultOwnerRole ?? null,
      defaultBudgetAmount: input.defaultBudgetAmount ?? null,
      checklistSchema: input.checklistSchema ?? null,
      metadata: input.metadata ?? null,
      libraryStatus: input.libraryStatus ?? 'draft',
      externalRef: input.externalRef ?? null,
      tags: input.tags ?? [],
    },
    include: { category: true },
  });
}

export async function updateWorkPackage(id: string, organizationId: string, input: UpdateWorkPackageInput) {
  await getWorkPackage(id, organizationId);

  if (input.libraryStatus && !LIBRARY_STATUSES.includes(input.libraryStatus as (typeof LIBRARY_STATUSES)[number])) {
    throw new PcsTenantError(`libraryStatus must be one of: ${LIBRARY_STATUSES.join(', ')}`, 'FORBIDDEN');
  }

  if (input.categoryId) {
    await validateCategory(input.categoryId, organizationId);
  }

  if (input.code) {
    const dup = await prisma.pcsWorkPackage.findFirst({
      where: { organizationId, code: input.code.trim(), NOT: { id } },
    });
    if (dup) {
      throw new PcsTenantError(`Work Package code "${input.code}" already exists`, 'FORBIDDEN');
    }
  }

  return prisma.pcsWorkPackage.update({
    where: { id },
    data: {
      ...(input.name !== undefined && { name: input.name.trim() }),
      ...(input.code !== undefined && { code: input.code.trim() }),
      ...(input.categoryId !== undefined && { categoryId: input.categoryId }),
      ...(input.description !== undefined && { description: input.description }),
      ...(input.defaultDurationDays !== undefined && { defaultDurationDays: input.defaultDurationDays }),
      ...(input.defaultOwnerRole !== undefined && { defaultOwnerRole: input.defaultOwnerRole }),
      ...(input.defaultBudgetAmount !== undefined && { defaultBudgetAmount: input.defaultBudgetAmount }),
      ...(input.checklistSchema !== undefined && { checklistSchema: input.checklistSchema }),
      ...(input.metadata !== undefined && { metadata: input.metadata }),
      ...(input.libraryStatus !== undefined && { libraryStatus: input.libraryStatus }),
      ...(input.externalRef !== undefined && { externalRef: input.externalRef }),
      ...(input.tags !== undefined && { tags: input.tags }),
    },
    include: { category: true },
  });
}

export async function deleteWorkPackage(id: string, organizationId: string) {
  await getWorkPackage(id, organizationId);

  const instanceCount = await prisma.pcsWorkPackageInstance.count({
    where: { workPackageId: id, organizationId },
  });
  if (instanceCount > 0) {
    throw new PcsTenantError('Cannot delete Work Package that has project instances', 'FORBIDDEN');
  }

  await prisma.pcsWorkPackage.delete({ where: { id } });
}

async function validateControlNode(
  projectId: string,
  organizationId: string,
  controlNodeId: string | null | undefined
) {
  if (!controlNodeId) return;
  const node = await prisma.pcsControlNode.findFirst({
    where: { id: controlNodeId, projectId, ...pcsOrgFilter(organizationId) },
  });
  if (!node) {
    throw new PcsTenantError('Planning Unit not found in this project', 'NOT_FOUND');
  }
}

export async function listWorkPackageInstances(
  projectId: string,
  organizationId: string,
  options: { controlNodeId?: string } = {}
) {
  await assertPcsProjectAccess(projectId, organizationId, { requirePcsEnabled: true });

  return prisma.pcsWorkPackageInstance.findMany({
    where: {
      projectId,
      ...pcsOrgFilter(organizationId),
      ...(options.controlNodeId && { controlNodeId: options.controlNodeId }),
    },
    include: {
      workPackage: { include: { category: true } },
      controlNode: true,
      _count: { select: { workItems: true } },
    },
    orderBy: [{ instanceCode: 'asc' }],
  });
}

export async function getWorkPackageInstance(id: string, organizationId: string) {
  const row = await prisma.pcsWorkPackageInstance.findFirst({
    where: { id, ...pcsOrgFilter(organizationId) },
    include: {
      workPackage: { include: { category: true } },
      controlNode: true,
      workItems: { orderBy: [{ code: 'asc' }] },
    },
  });
  if (!row) {
    throw new PcsTenantError('Work Package instance not found', 'NOT_FOUND');
  }
  return row;
}

export async function createWorkPackageInstance(input: CreateWorkPackageInstanceInput) {
  await assertPcsProjectAccess(input.projectId, input.organizationId, { requirePcsEnabled: true });
  await getWorkPackage(input.workPackageId, input.organizationId);
  await validateControlNode(input.projectId, input.organizationId, input.controlNodeId);

  const instanceCode = input.instanceCode.trim();
  const name = input.name.trim();
  if (!instanceCode || !name) {
    throw new PcsTenantError('instanceCode and name are required', 'FORBIDDEN');
  }

  const duplicate = await prisma.pcsWorkPackageInstance.findFirst({
    where: { projectId: input.projectId, instanceCode },
  });
  if (duplicate) {
    throw new PcsTenantError(`Instance code "${instanceCode}" already exists in project`, 'FORBIDDEN');
  }

  return prisma.pcsWorkPackageInstance.create({
    data: {
      organizationId: input.organizationId,
      projectId: input.projectId,
      workPackageId: input.workPackageId,
      controlNodeId: input.controlNodeId ?? null,
      instanceCode,
      name,
      plannedStart: parseDate(input.plannedStart) ?? null,
      plannedFinish: parseDate(input.plannedFinish) ?? null,
      lifecycleStatus: 'draft',
      readinessState: 'not_evaluated',
      metadata: input.metadata ?? null,
      externalRef: input.externalRef ?? null,
      tags: input.tags ?? [],
    },
    include: {
      workPackage: { include: { category: true } },
      controlNode: true,
    },
  });
}

export async function updateWorkPackageInstance(
  id: string,
  organizationId: string,
  input: UpdateWorkPackageInstanceInput
) {
  const existing = await getWorkPackageInstance(id, organizationId);

  if (input.controlNodeId !== undefined) {
    await validateControlNode(existing.projectId, organizationId, input.controlNodeId);
  }

  if (input.instanceCode && input.instanceCode !== existing.instanceCode) {
    const dup = await prisma.pcsWorkPackageInstance.findFirst({
      where: {
        projectId: existing.projectId,
        instanceCode: input.instanceCode.trim(),
        NOT: { id },
      },
    });
    if (dup) {
      throw new PcsTenantError(`Instance code "${input.instanceCode}" already exists`, 'FORBIDDEN');
    }
  }

  return prisma.pcsWorkPackageInstance.update({
    where: { id },
    data: {
      ...(input.name !== undefined && { name: input.name.trim() }),
      ...(input.instanceCode !== undefined && { instanceCode: input.instanceCode.trim() }),
      ...(input.controlNodeId !== undefined && { controlNodeId: input.controlNodeId }),
      ...(input.plannedStart !== undefined && { plannedStart: parseDate(input.plannedStart) }),
      ...(input.plannedFinish !== undefined && { plannedFinish: parseDate(input.plannedFinish) }),
      ...(input.actualStart !== undefined && { actualStart: parseDate(input.actualStart) }),
      ...(input.actualFinish !== undefined && { actualFinish: parseDate(input.actualFinish) }),
      ...(input.metadata !== undefined && { metadata: input.metadata }),
      ...(input.externalRef !== undefined && { externalRef: input.externalRef }),
      ...(input.tags !== undefined && { tags: input.tags }),
    },
    include: {
      workPackage: { include: { category: true } },
      controlNode: true,
      workItems: { orderBy: [{ code: 'asc' }] },
    },
  });
}

export async function deleteWorkPackageInstance(id: string, organizationId: string) {
  const instance = await getWorkPackageInstance(id, organizationId);

  if (instance.lifecycleStatus !== 'draft') {
    throw new PcsTenantError('Only draft Work Package instances can be deleted', 'FORBIDDEN');
  }

  await prisma.pcsWorkPackageInstance.delete({ where: { id } });
}

function computeWorkItemProgress(workItems: Array<{ percentComplete: number | null; lifecycleStatus: string }>) {
  if (workItems.length === 0) return 0;
  const total = workItems.reduce((sum, item) => sum + (item.percentComplete ?? 0), 0);
  return total / workItems.length;
}

function allWorkItemsComplete(
  workItems: Array<{ percentComplete: number | null; lifecycleStatus: string }>
): boolean {
  if (workItems.length === 0) return false;
  return workItems.every(
    (item) =>
      item.lifecycleStatus === 'completed' ||
      item.lifecycleStatus === 'verified' ||
      (item.percentComplete ?? 0) >= 100
  );
}

async function buildTransitionContext(
  instance: {
    id: string;
    organizationId: string;
    projectId: string;
    plannedStart: Date | null;
    plannedFinish: Date | null;
    actualStart: Date | null;
    workItems: Array<{ percentComplete: number | null; lifecycleStatus: string }>;
  },
  input: TransitionWorkPackageInstanceInput
): Promise<LifecycleTransitionContext> {
  const depResult = await evaluateDependencies({
    organizationId: instance.organizationId,
    projectId: instance.projectId,
    entityType: 'work_package_instance',
    entityId: instance.id,
  });

  const progressEventCount = await prisma.pcsProgressEvent.count({
    where: { workPackageInstanceId: instance.id },
  });

  const hasStartSignal =
    input.hasStartSignal === true ||
    instance.actualStart != null ||
    progressEventCount > 0;

  return {
    workItemCount: instance.workItems.length,
    plannedStart: instance.plannedStart,
    plannedFinish: instance.plannedFinish,
    hasBlockingConstraints: false,
    dependenciesSatisfied: depResult.blockedBy.length === 0,
    allWorkItemsComplete: allWorkItemsComplete(instance.workItems),
    progressPercent: computeWorkItemProgress(instance.workItems),
    completionThreshold: input.completionThreshold,
    hasStartSignal,
    hasReviewerSignOff: input.hasReviewerSignOff === true,
    isAdminRollback: input.isAdminRollback === true,
    rollbackReason: input.rollbackReason,
  };
}

export async function transitionWorkPackageInstance(
  id: string,
  organizationId: string,
  input: TransitionWorkPackageInstanceInput
) {
  if (!isValidLifecycleStatus(input.toStatus)) {
    throw new PcsTenantError(`Invalid lifecycle status: ${input.toStatus}`, 'FORBIDDEN');
  }

  const instance = await getWorkPackageInstance(id, organizationId);
  const from = instance.lifecycleStatus as PcsLifecycleStatus;

  const ctx = await buildTransitionContext(instance, input);
  const result = evaluateTransition(from, input.toStatus, ctx);

  if (!result.allowed) {
    logTransitionRejection(result, id);
    throw new PcsTenantError(result.reason ?? 'Lifecycle transition rejected', 'FORBIDDEN');
  }

  const updateData: {
    lifecycleStatus: string;
    readinessState: string;
    actualStart?: Date;
    actualFinish?: Date;
  } = {
    lifecycleStatus: input.toStatus,
    readinessState: computeReadinessState(input.toStatus, ctx),
  };

  if (input.toStatus === 'in_progress' && !instance.actualStart) {
    updateData.actualStart = new Date();
  }
  if (input.toStatus === 'completed' && !instance.actualFinish) {
    updateData.actualFinish = new Date();
  }
  if (input.isAdminRollback && input.toStatus === 'draft') {
    console.warn('[PCS Lifecycle] Admin rollback to draft', {
      instanceId: id,
      from,
      reason: input.rollbackReason,
    });
  }

  return prisma.pcsWorkPackageInstance.update({
    where: { id },
    data: updateData,
    include: {
      workPackage: { include: { category: true } },
      controlNode: true,
      workItems: { orderBy: [{ code: 'asc' }] },
    },
  });
}

export async function getAllowedInstanceTransitions(id: string, organizationId: string) {
  const instance = await getWorkPackageInstance(id, organizationId);
  const from = instance.lifecycleStatus as PcsLifecycleStatus;
  const { getAllowedTransitions } = await import('./lifecycleEngine');
  return {
    currentStatus: from,
    allowed: getAllowedTransitions(from),
  };
}
