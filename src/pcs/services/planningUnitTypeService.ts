import prisma from '../../database';
import { PcsTenantError, pcsOrgFilter } from '../utils/pcsTenant';

export interface CreatePlanningUnitTypeInput {
  organizationId: string;
  code: string;
  name: string;
  description?: string;
  sortOrder?: number;
  metadata?: string;
}

export interface UpdatePlanningUnitTypeInput {
  name?: string;
  description?: string | null;
  sortOrder?: number;
  metadata?: string | null;
  isActive?: boolean;
}

export async function listPlanningUnitTypes(organizationId: string) {
  return prisma.pcsPlanningUnitType.findMany({
    where: pcsOrgFilter(organizationId),
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
  });
}

export async function getPlanningUnitType(id: string, organizationId: string) {
  const row = await prisma.pcsPlanningUnitType.findFirst({
    where: { id, ...pcsOrgFilter(organizationId) },
  });
  if (!row) {
    throw new PcsTenantError('Planning Unit type not found', 'NOT_FOUND');
  }
  return row;
}

export async function createPlanningUnitType(input: CreatePlanningUnitTypeInput) {
  const code = input.code.trim();
  const name = input.name.trim();
  if (!code || !name) {
    throw new PcsTenantError('Code and name are required', 'FORBIDDEN');
  }

  const existing = await prisma.pcsPlanningUnitType.findFirst({
    where: { organizationId: input.organizationId, code },
  });
  if (existing) {
    throw new PcsTenantError(`Planning Unit type code "${code}" already exists`, 'FORBIDDEN');
  }

  return prisma.pcsPlanningUnitType.create({
    data: {
      organizationId: input.organizationId,
      code,
      name,
      description: input.description ?? null,
      sortOrder: input.sortOrder ?? 0,
      metadata: input.metadata ?? null,
    },
  });
}

export async function updatePlanningUnitType(
  id: string,
  organizationId: string,
  input: UpdatePlanningUnitTypeInput
) {
  await getPlanningUnitType(id, organizationId);
  return prisma.pcsPlanningUnitType.update({
    where: { id },
    data: {
      ...(input.name !== undefined && { name: input.name.trim() }),
      ...(input.description !== undefined && { description: input.description }),
      ...(input.sortOrder !== undefined && { sortOrder: input.sortOrder }),
      ...(input.metadata !== undefined && { metadata: input.metadata }),
      ...(input.isActive !== undefined && { isActive: input.isActive }),
    },
  });
}

export async function deletePlanningUnitType(id: string, organizationId: string) {
  await getPlanningUnitType(id, organizationId);

  const inUse = await prisma.pcsControlNode.count({
    where: { planningUnitTypeId: id, organizationId },
  });
  if (inUse > 0) {
    throw new PcsTenantError(
      'Cannot delete Planning Unit type that is in use by Planning Units',
      'FORBIDDEN'
    );
  }

  await prisma.pcsPlanningUnitType.delete({ where: { id } });
}
