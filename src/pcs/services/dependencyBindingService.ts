import prisma from '../../database';
import { assertPcsProjectAccess, PcsTenantError, pcsOrgFilter } from '../utils/pcsTenant';
import { getDependencyRule } from './dependencyRuleService';
import {
  detectCycles,
  entityKey,
  evaluateDependencies,
  PcsDependencyEntityType,
  wouldCreateCycle,
} from './dependencyEngine';

const ENTITY_TYPES = ['work_package_instance', 'work_item'] as const;

export interface CreateDependencyBindingInput {
  organizationId: string;
  projectId: string;
  ruleDefinitionId: string;
  predecessorType: string;
  predecessorId: string;
  successorType: string;
  successorId: string;
  overrideLagDays?: number | null;
  metadata?: string | null;
  externalRef?: string | null;
  tags?: string[];
  isActive?: boolean;
}

export interface UpdateDependencyBindingInput {
  overrideLagDays?: number | null;
  metadata?: string | null;
  externalRef?: string | null;
  tags?: string[];
  isActive?: boolean;
}

function validateEntityType(type: string, label: string) {
  if (!(ENTITY_TYPES as readonly string[]).includes(type)) {
    throw new PcsTenantError(
      `${label} must be one of: ${ENTITY_TYPES.join(', ')} (Phase 1A)`,
      'FORBIDDEN'
    );
  }
}

async function assertEntityInProject(
  type: string,
  id: string,
  projectId: string,
  organizationId: string
) {
  if (type === 'work_package_instance') {
    const row = await prisma.pcsWorkPackageInstance.findFirst({
      where: { id, projectId, ...pcsOrgFilter(organizationId) },
      select: { id: true },
    });
    if (!row) throw new PcsTenantError('Predecessor/successor Work Package not found', 'NOT_FOUND');
    return;
  }
  if (type === 'work_item') {
    const row = await prisma.pcsWorkItem.findFirst({
      where: { id, projectId, ...pcsOrgFilter(organizationId) },
      select: { id: true },
    });
    if (!row) throw new PcsTenantError('Predecessor/successor Work Item not found', 'NOT_FOUND');
  }
}

export async function listDependencyBindings(projectId: string, organizationId: string) {
  await assertPcsProjectAccess(projectId, organizationId, { requirePcsEnabled: true });

  return prisma.pcsDependencyBinding.findMany({
    where: { projectId, ...pcsOrgFilter(organizationId) },
    include: { ruleDefinition: true },
    orderBy: [{ createdAt: 'asc' }],
  });
}

export async function getDependencyBinding(id: string, organizationId: string) {
  const row = await prisma.pcsDependencyBinding.findFirst({
    where: { id, ...pcsOrgFilter(organizationId) },
    include: { ruleDefinition: true },
  });
  if (!row) {
    throw new PcsTenantError('Dependency Link not found', 'NOT_FOUND');
  }
  return row;
}

export async function createDependencyBinding(input: CreateDependencyBindingInput) {
  await assertPcsProjectAccess(input.projectId, input.organizationId, { requirePcsEnabled: true });
  const rule = await getDependencyRule(input.ruleDefinitionId, input.organizationId);
  if (!rule.isActive) {
    throw new PcsTenantError('Cannot bind an inactive Dependency Rule', 'FORBIDDEN');
  }

  validateEntityType(input.predecessorType, 'predecessorType');
  validateEntityType(input.successorType, 'successorType');

  if (
    input.predecessorType === input.successorType &&
    input.predecessorId === input.successorId
  ) {
    throw new PcsTenantError('Cannot bind an entity to itself', 'FORBIDDEN');
  }

  await assertEntityInProject(
    input.predecessorType,
    input.predecessorId,
    input.projectId,
    input.organizationId
  );
  await assertEntityInProject(
    input.successorType,
    input.successorId,
    input.projectId,
    input.organizationId
  );

  const existingBindings = await prisma.pcsDependencyBinding.findMany({
    where: { projectId: input.projectId, organizationId: input.organizationId, isActive: true },
    select: {
      id: true,
      ruleDefinitionId: true,
      predecessorType: true,
      predecessorId: true,
      successorType: true,
      successorId: true,
      overrideLagDays: true,
      isActive: true,
    },
  });

  if (
    wouldCreateCycle(
      existingBindings,
      input.predecessorType,
      input.predecessorId,
      input.successorType,
      input.successorId
    )
  ) {
    throw new PcsTenantError('Binding would create a dependency cycle', 'FORBIDDEN');
  }

  const duplicate = existingBindings.find(
    (b) =>
      b.predecessorType === input.predecessorType &&
      b.predecessorId === input.predecessorId &&
      b.successorType === input.successorType &&
      b.successorId === input.successorId &&
      b.ruleDefinitionId === input.ruleDefinitionId
  );
  if (duplicate) {
    throw new PcsTenantError('Identical Dependency Link already exists', 'FORBIDDEN');
  }

  return prisma.pcsDependencyBinding.create({
    data: {
      organizationId: input.organizationId,
      projectId: input.projectId,
      ruleDefinitionId: input.ruleDefinitionId,
      predecessorType: input.predecessorType,
      predecessorId: input.predecessorId,
      successorType: input.successorType,
      successorId: input.successorId,
      overrideLagDays: input.overrideLagDays ?? null,
      metadata: input.metadata ?? null,
      externalRef: input.externalRef ?? null,
      tags: input.tags ?? [],
      isActive: input.isActive ?? true,
    },
    include: { ruleDefinition: true },
  });
}

export async function updateDependencyBinding(
  id: string,
  organizationId: string,
  input: UpdateDependencyBindingInput
) {
  await getDependencyBinding(id, organizationId);
  return prisma.pcsDependencyBinding.update({
    where: { id },
    data: {
      ...(input.overrideLagDays !== undefined && { overrideLagDays: input.overrideLagDays }),
      ...(input.metadata !== undefined && { metadata: input.metadata }),
      ...(input.externalRef !== undefined && { externalRef: input.externalRef }),
      ...(input.tags !== undefined && { tags: input.tags }),
      ...(input.isActive !== undefined && { isActive: input.isActive }),
    },
    include: { ruleDefinition: true },
  });
}

export async function deleteDependencyBinding(id: string, organizationId: string) {
  await getDependencyBinding(id, organizationId);
  await prisma.pcsDependencyBinding.delete({ where: { id } });
}

export async function evaluateEntityDependencies(
  projectId: string,
  organizationId: string,
  entityType: PcsDependencyEntityType,
  entityId: string
) {
  await assertPcsProjectAccess(projectId, organizationId, { requirePcsEnabled: true });

  if (entityType === 'work_package_instance') {
    const row = await prisma.pcsWorkPackageInstance.findFirst({
      where: { id: entityId, projectId, ...pcsOrgFilter(organizationId) },
    });
    if (!row) throw new PcsTenantError('Work Package instance not found', 'NOT_FOUND');
  } else {
    const row = await prisma.pcsWorkItem.findFirst({
      where: { id: entityId, projectId, ...pcsOrgFilter(organizationId) },
    });
    if (!row) throw new PcsTenantError('Work Item not found', 'NOT_FOUND');
  }

  const result = await evaluateDependencies({
    organizationId,
    projectId,
    entityType,
    entityId,
  });

  return {
    entityKey: entityKey(entityType, entityId),
    ...result,
    cyclesInProject: detectCycles(
      (
        await prisma.pcsDependencyBinding.findMany({
          where: { projectId, organizationId, isActive: true },
        })
      ).map((b) => ({
        id: b.id,
        ruleDefinitionId: b.ruleDefinitionId,
        predecessorType: b.predecessorType,
        predecessorId: b.predecessorId,
        successorType: b.successorType,
        successorId: b.successorId,
        overrideLagDays: b.overrideLagDays,
        isActive: b.isActive,
      }))
    ),
  };
}
