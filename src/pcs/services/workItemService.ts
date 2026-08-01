import prisma from '../../database';
import { isValidLifecycleStatus } from './lifecycleEngine';
import { PcsTenantError, pcsOrgFilter } from '../utils/pcsTenant';
import { getWorkPackageInstance } from './workPackageService';

const ITEM_TYPES = ['work', 'checklist', 'inspection', 'quantity'] as const;

export interface CreateWorkItemInput {
  organizationId: string;
  projectId: string;
  workPackageInstanceId: string;
  code: string;
  name: string;
  itemType?: string;
  plannedStart?: Date | string | null;
  plannedFinish?: Date | string | null;
  durationDays?: number;
  percentComplete?: number;
  lifecycleStatus?: string;
  metadata?: string;
  externalRef?: string;
  tags?: string[];
}

export interface UpdateWorkItemInput {
  name?: string;
  code?: string;
  itemType?: string;
  plannedStart?: Date | string | null;
  plannedFinish?: Date | string | null;
  actualStart?: Date | string | null;
  actualFinish?: Date | string | null;
  durationDays?: number | null;
  percentComplete?: number | null;
  lifecycleStatus?: string;
  metadata?: string | null;
  externalRef?: string | null;
  tags?: string[];
}

function parseDate(value: Date | string | null | undefined): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return value instanceof Date ? value : new Date(value);
}

function validateItemType(itemType: string) {
  if (!ITEM_TYPES.includes(itemType as (typeof ITEM_TYPES)[number])) {
    throw new PcsTenantError(`itemType must be one of: ${ITEM_TYPES.join(', ')}`, 'FORBIDDEN');
  }
}

function validateLifecycleStatus(status: string) {
  if (!isValidLifecycleStatus(status)) {
    throw new PcsTenantError(`Invalid lifecycle status: ${status}`, 'FORBIDDEN');
  }
}

async function assertInstanceInProject(
  workPackageInstanceId: string,
  projectId: string,
  organizationId: string
) {
  const instance = await prisma.pcsWorkPackageInstance.findFirst({
    where: { id: workPackageInstanceId, projectId, ...pcsOrgFilter(organizationId) },
    include: { _count: { select: { workItems: true } } },
  });
  if (!instance) {
    throw new PcsTenantError('Work Package instance not found in this project', 'NOT_FOUND');
  }
  return instance;
}

export async function listWorkItems(
  workPackageInstanceId: string,
  projectId: string,
  organizationId: string
) {
  await assertInstanceInProject(workPackageInstanceId, projectId, organizationId);

  return prisma.pcsWorkItem.findMany({
    where: { workPackageInstanceId, ...pcsOrgFilter(organizationId) },
    orderBy: [{ code: 'asc' }],
  });
}

export async function getWorkItem(id: string, organizationId: string) {
  const row = await prisma.pcsWorkItem.findFirst({
    where: { id, ...pcsOrgFilter(organizationId) },
  });
  if (!row) {
    throw new PcsTenantError('Work Item not found', 'NOT_FOUND');
  }
  return row;
}

export async function createWorkItem(input: CreateWorkItemInput) {
  await assertInstanceInProject(
    input.workPackageInstanceId,
    input.projectId,
    input.organizationId
  );

  const code = input.code.trim();
  const name = input.name.trim();
  if (!code || !name) {
    throw new PcsTenantError('Code and name are required', 'FORBIDDEN');
  }

  const itemType = input.itemType ?? 'work';
  validateItemType(itemType);

  if (input.lifecycleStatus) {
    validateLifecycleStatus(input.lifecycleStatus);
  }

  const duplicate = await prisma.pcsWorkItem.findFirst({
    where: { workPackageInstanceId: input.workPackageInstanceId, code },
  });
  if (duplicate) {
    throw new PcsTenantError(`Work Item code "${code}" already exists in this instance`, 'FORBIDDEN');
  }

  return prisma.pcsWorkItem.create({
    data: {
      organizationId: input.organizationId,
      projectId: input.projectId,
      workPackageInstanceId: input.workPackageInstanceId,
      code,
      name,
      itemType,
      plannedStart: parseDate(input.plannedStart) ?? null,
      plannedFinish: parseDate(input.plannedFinish) ?? null,
      durationDays: input.durationDays ?? null,
      percentComplete: input.percentComplete ?? null,
      lifecycleStatus: input.lifecycleStatus ?? 'draft',
      metadata: input.metadata ?? null,
      externalRef: input.externalRef ?? null,
      tags: input.tags ?? [],
    },
  });
}

export async function updateWorkItem(id: string, organizationId: string, input: UpdateWorkItemInput) {
  const existing = await getWorkItem(id, organizationId);

  if (input.itemType) {
    validateItemType(input.itemType);
  }
  if (input.lifecycleStatus) {
    validateLifecycleStatus(input.lifecycleStatus);
  }

  if (input.code && input.code !== existing.code) {
    const dup = await prisma.pcsWorkItem.findFirst({
      where: {
        workPackageInstanceId: existing.workPackageInstanceId,
        code: input.code.trim(),
        NOT: { id },
      },
    });
    if (dup) {
      throw new PcsTenantError(`Work Item code "${input.code}" already exists`, 'FORBIDDEN');
    }
  }

  return prisma.pcsWorkItem.update({
    where: { id },
    data: {
      ...(input.name !== undefined && { name: input.name.trim() }),
      ...(input.code !== undefined && { code: input.code.trim() }),
      ...(input.itemType !== undefined && { itemType: input.itemType }),
      ...(input.plannedStart !== undefined && { plannedStart: parseDate(input.plannedStart) }),
      ...(input.plannedFinish !== undefined && { plannedFinish: parseDate(input.plannedFinish) }),
      ...(input.actualStart !== undefined && { actualStart: parseDate(input.actualStart) }),
      ...(input.actualFinish !== undefined && { actualFinish: parseDate(input.actualFinish) }),
      ...(input.durationDays !== undefined && { durationDays: input.durationDays }),
      ...(input.percentComplete !== undefined && { percentComplete: input.percentComplete }),
      ...(input.lifecycleStatus !== undefined && { lifecycleStatus: input.lifecycleStatus }),
      ...(input.metadata !== undefined && { metadata: input.metadata }),
      ...(input.externalRef !== undefined && { externalRef: input.externalRef }),
      ...(input.tags !== undefined && { tags: input.tags }),
    },
  });
}

export async function deleteWorkItem(
  id: string,
  organizationId: string,
  workPackageInstanceId: string,
  projectId: string
) {
  const item = await getWorkItem(id, organizationId);
  if (item.workPackageInstanceId !== workPackageInstanceId) {
    throw new PcsTenantError('Work Item not found in this instance', 'NOT_FOUND');
  }
  if (item.projectId !== projectId) {
    throw new PcsTenantError('Work Item not found in this project', 'NOT_FOUND');
  }

  const instance = await getWorkPackageInstance(workPackageInstanceId, organizationId);
  const beyondDraft = instance.lifecycleStatus !== 'draft';
  const itemCount = instance.workItems.length;

  if (beyondDraft && itemCount <= 1) {
    throw new PcsTenantError(
      'Cannot remove the last Work Item from a committed Work Package instance (invariant P2)',
      'FORBIDDEN'
    );
  }

  await prisma.pcsWorkItem.delete({ where: { id } });
}
