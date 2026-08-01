import prisma from '../../database';
import { assertPcsProjectAccess, PcsTenantError, pcsOrgFilter } from '../utils/pcsTenant';

const WORKFRONT_STATUSES = ['active', 'inactive', 'closed'] as const;
const ASSIGNABLE_TYPES = ['work_package_instance', 'work_item'] as const;
const ASSIGNMENT_STATUSES = ['active', 'paused', 'completed'] as const;
const RESPONSIBLE_PARTY_TYPES = ['internal', 'external_party', 'department'] as const;

export interface CreateWorkfrontInput {
  organizationId: string;
  projectId: string;
  code: string;
  name: string;
  workfrontType: string;
  controlNodeId?: string | null;
  status?: string;
  responsiblePartyId?: string | null;
  responsiblePartyType?: string | null;
  metadata?: string | null;
  externalRef?: string | null;
  tags?: string[];
}

export interface UpdateWorkfrontInput {
  name?: string;
  code?: string;
  workfrontType?: string;
  controlNodeId?: string | null;
  status?: string;
  responsiblePartyId?: string | null;
  responsiblePartyType?: string | null;
  metadata?: string | null;
  externalRef?: string | null;
  tags?: string[];
}

export interface CreateWorkfrontAssignmentInput {
  organizationId: string;
  projectId: string;
  workfrontId: string;
  assignableType: string;
  assignableId: string;
  status?: string;
  metadata?: string | null;
}

export interface UpdateWorkfrontAssignmentInput {
  status?: string;
  metadata?: string | null;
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

async function assertAssignableInProject(
  type: string,
  id: string,
  projectId: string,
  organizationId: string
) {
  if (!(ASSIGNABLE_TYPES as readonly string[]).includes(type)) {
    throw new PcsTenantError(
      `assignableType must be one of: ${ASSIGNABLE_TYPES.join(', ')}`,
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
  const row = await prisma.pcsWorkItem.findFirst({
    where: { id, projectId, ...pcsOrgFilter(organizationId) },
  });
  if (!row) throw new PcsTenantError('Work Item not found', 'NOT_FOUND');
}

export async function listWorkfronts(projectId: string, organizationId: string) {
  await assertPcsProjectAccess(projectId, organizationId, { requirePcsEnabled: true });
  return prisma.pcsWorkfront.findMany({
    where: { projectId, ...pcsOrgFilter(organizationId) },
    include: {
      controlNode: true,
      _count: { select: { assignments: true, progressEvents: true } },
    },
    orderBy: [{ code: 'asc' }],
  });
}

export async function getWorkfront(id: string, organizationId: string) {
  const row = await prisma.pcsWorkfront.findFirst({
    where: { id, ...pcsOrgFilter(organizationId) },
    include: {
      controlNode: true,
      assignments: true,
    },
  });
  if (!row) throw new PcsTenantError('Workfront not found', 'NOT_FOUND');
  return row;
}

export async function createWorkfront(input: CreateWorkfrontInput) {
  await assertPcsProjectAccess(input.projectId, input.organizationId, { requirePcsEnabled: true });
  await validateControlNode(input.projectId, input.organizationId, input.controlNodeId);

  const code = input.code.trim();
  const name = input.name.trim();
  const workfrontType = input.workfrontType.trim();
  if (!code || !name || !workfrontType) {
    throw new PcsTenantError('code, name, and workfrontType are required', 'FORBIDDEN');
  }

  if (input.status && !(WORKFRONT_STATUSES as readonly string[]).includes(input.status)) {
    throw new PcsTenantError(
      `status must be one of: ${WORKFRONT_STATUSES.join(', ')}`,
      'FORBIDDEN'
    );
  }

  if (
    input.responsiblePartyType &&
    !(RESPONSIBLE_PARTY_TYPES as readonly string[]).includes(input.responsiblePartyType)
  ) {
    throw new PcsTenantError(
      `responsiblePartyType must be one of: ${RESPONSIBLE_PARTY_TYPES.join(', ')}`,
      'FORBIDDEN'
    );
  }

  const dup = await prisma.pcsWorkfront.findFirst({
    where: { projectId: input.projectId, code },
  });
  if (dup) {
    throw new PcsTenantError(`Workfront code "${code}" already exists in project`, 'FORBIDDEN');
  }

  return prisma.pcsWorkfront.create({
    data: {
      organizationId: input.organizationId,
      projectId: input.projectId,
      code,
      name,
      workfrontType,
      controlNodeId: input.controlNodeId ?? null,
      status: input.status ?? 'active',
      responsiblePartyId: input.responsiblePartyId ?? null,
      responsiblePartyType: input.responsiblePartyType ?? null,
      metadata: input.metadata ?? null,
      externalRef: input.externalRef ?? null,
      tags: input.tags ?? [],
    },
    include: { controlNode: true },
  });
}

export async function updateWorkfront(
  id: string,
  organizationId: string,
  input: UpdateWorkfrontInput
) {
  const existing = await getWorkfront(id, organizationId);

  if (input.controlNodeId !== undefined) {
    await validateControlNode(existing.projectId, organizationId, input.controlNodeId);
  }

  if (input.status && !(WORKFRONT_STATUSES as readonly string[]).includes(input.status)) {
    throw new PcsTenantError(
      `status must be one of: ${WORKFRONT_STATUSES.join(', ')}`,
      'FORBIDDEN'
    );
  }

  if (input.code && input.code !== existing.code) {
    const dup = await prisma.pcsWorkfront.findFirst({
      where: { projectId: existing.projectId, code: input.code.trim(), NOT: { id } },
    });
    if (dup) {
      throw new PcsTenantError(`Workfront code "${input.code}" already exists`, 'FORBIDDEN');
    }
  }

  return prisma.pcsWorkfront.update({
    where: { id },
    data: {
      ...(input.name !== undefined && { name: input.name.trim() }),
      ...(input.code !== undefined && { code: input.code.trim() }),
      ...(input.workfrontType !== undefined && { workfrontType: input.workfrontType.trim() }),
      ...(input.controlNodeId !== undefined && { controlNodeId: input.controlNodeId }),
      ...(input.status !== undefined && { status: input.status }),
      ...(input.responsiblePartyId !== undefined && {
        responsiblePartyId: input.responsiblePartyId,
      }),
      ...(input.responsiblePartyType !== undefined && {
        responsiblePartyType: input.responsiblePartyType,
      }),
      ...(input.metadata !== undefined && { metadata: input.metadata }),
      ...(input.externalRef !== undefined && { externalRef: input.externalRef }),
      ...(input.tags !== undefined && { tags: input.tags }),
    },
    include: { controlNode: true, assignments: true },
  });
}

export async function deleteWorkfront(id: string, organizationId: string) {
  await getWorkfront(id, organizationId);
  await prisma.pcsWorkfront.delete({ where: { id } });
}

export async function listWorkfrontAssignments(
  workfrontId: string,
  projectId: string,
  organizationId: string
) {
  const wf = await getWorkfront(workfrontId, organizationId);
  if (wf.projectId !== projectId) {
    throw new PcsTenantError('Workfront not found in this project', 'NOT_FOUND');
  }
  return prisma.pcsWorkfrontAssignment.findMany({
    where: { workfrontId, projectId, ...pcsOrgFilter(organizationId) },
    orderBy: [{ createdAt: 'asc' }],
  });
}

export async function createWorkfrontAssignment(input: CreateWorkfrontAssignmentInput) {
  const wf = await getWorkfront(input.workfrontId, input.organizationId);
  if (wf.projectId !== input.projectId) {
    throw new PcsTenantError('Workfront not found in this project', 'NOT_FOUND');
  }

  await assertAssignableInProject(
    input.assignableType,
    input.assignableId,
    input.projectId,
    input.organizationId
  );

  if (
    input.status &&
    !(ASSIGNMENT_STATUSES as readonly string[]).includes(input.status)
  ) {
    throw new PcsTenantError(
      `status must be one of: ${ASSIGNMENT_STATUSES.join(', ')}`,
      'FORBIDDEN'
    );
  }

  const duplicate = await prisma.pcsWorkfrontAssignment.findFirst({
    where: {
      workfrontId: input.workfrontId,
      assignableType: input.assignableType,
      assignableId: input.assignableId,
      status: 'active',
    },
  });
  if (duplicate) {
    throw new PcsTenantError('Active assignment already exists for this work scope', 'FORBIDDEN');
  }

  return prisma.pcsWorkfrontAssignment.create({
    data: {
      organizationId: input.organizationId,
      projectId: input.projectId,
      workfrontId: input.workfrontId,
      assignableType: input.assignableType,
      assignableId: input.assignableId,
      status: input.status ?? 'active',
      metadata: input.metadata ?? null,
    },
  });
}

export async function getWorkfrontAssignment(id: string, organizationId: string) {
  const row = await prisma.pcsWorkfrontAssignment.findFirst({
    where: { id, ...pcsOrgFilter(organizationId) },
  });
  if (!row) throw new PcsTenantError('Workfront assignment not found', 'NOT_FOUND');
  return row;
}

export async function updateWorkfrontAssignment(
  id: string,
  organizationId: string,
  input: UpdateWorkfrontAssignmentInput
) {
  await getWorkfrontAssignment(id, organizationId);
  if (
    input.status &&
    !(ASSIGNMENT_STATUSES as readonly string[]).includes(input.status)
  ) {
    throw new PcsTenantError(
      `status must be one of: ${ASSIGNMENT_STATUSES.join(', ')}`,
      'FORBIDDEN'
    );
  }
  return prisma.pcsWorkfrontAssignment.update({
    where: { id },
    data: {
      ...(input.status !== undefined && { status: input.status }),
      ...(input.metadata !== undefined && { metadata: input.metadata }),
    },
  });
}

export async function deleteWorkfrontAssignment(id: string, organizationId: string) {
  await getWorkfrontAssignment(id, organizationId);
  await prisma.pcsWorkfrontAssignment.delete({ where: { id } });
}
