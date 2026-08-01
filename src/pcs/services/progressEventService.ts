import prisma from '../../database';
import { assertPcsProjectAccess, PcsTenantError, pcsOrgFilter } from '../utils/pcsTenant';
import { getWorkfront } from './workfrontService';

export interface CreateProgressEventInput {
  organizationId: string;
  projectId: string;
  workfrontId: string;
  reportedById: string;
  eventDate: Date | string;
  workItemId?: string | null;
  workPackageInstanceId?: string | null;
  percentComplete?: number | null;
  note?: string | null;
  metadata?: string | null;
}

function parseDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

async function validateProgressTargets(
  input: CreateProgressEventInput
): Promise<{ workItemId: string | null; workPackageInstanceId: string | null }> {
  if (!input.workItemId && !input.workPackageInstanceId) {
    throw new PcsTenantError(
      'Either workItemId or workPackageInstanceId is required',
      'FORBIDDEN'
    );
  }

  let workItemId = input.workItemId ?? null;
  let workPackageInstanceId = input.workPackageInstanceId ?? null;

  if (workItemId) {
    const item = await prisma.pcsWorkItem.findFirst({
      where: {
        id: workItemId,
        projectId: input.projectId,
        ...pcsOrgFilter(input.organizationId),
      },
    });
    if (!item) throw new PcsTenantError('Work Item not found', 'NOT_FOUND');
    workPackageInstanceId = item.workPackageInstanceId;
  }

  if (workPackageInstanceId) {
    const instance = await prisma.pcsWorkPackageInstance.findFirst({
      where: {
        id: workPackageInstanceId,
        projectId: input.projectId,
        ...pcsOrgFilter(input.organizationId),
      },
    });
    if (!instance) throw new PcsTenantError('Work Package instance not found', 'NOT_FOUND');
  }

  if (workItemId && input.workPackageInstanceId) {
    const item = await prisma.pcsWorkItem.findFirst({
      where: { id: workItemId, workPackageInstanceId: input.workPackageInstanceId },
    });
    if (!item) {
      throw new PcsTenantError('Work Item does not belong to the specified package instance', 'FORBIDDEN');
    }
  }

  return { workItemId, workPackageInstanceId };
}

async function assertWorkItemAssignedToWorkfront(
  workfrontId: string,
  workItemId: string,
  workPackageInstanceId: string,
  organizationId: string
) {
  const [itemAssignment, packageAssignment] = await Promise.all([
    prisma.pcsWorkfrontAssignment.findFirst({
      where: {
        workfrontId,
        assignableType: 'work_item',
        assignableId: workItemId,
        status: 'active',
        ...pcsOrgFilter(organizationId),
      },
    }),
    prisma.pcsWorkfrontAssignment.findFirst({
      where: {
        workfrontId,
        assignableType: 'work_package_instance',
        assignableId: workPackageInstanceId,
        status: 'active',
        ...pcsOrgFilter(organizationId),
      },
    }),
  ]);

  if (!itemAssignment && !packageAssignment) {
    throw new PcsTenantError(
      'Work scope is not assigned to this Workfront',
      'FORBIDDEN'
    );
  }
}

export async function listProgressEvents(
  workfrontId: string,
  projectId: string,
  organizationId: string,
  options: { workItemId?: string; workPackageInstanceId?: string } = {}
) {
  const wf = await getWorkfront(workfrontId, organizationId);
  if (wf.projectId !== projectId) {
    throw new PcsTenantError('Workfront not found in this project', 'NOT_FOUND');
  }

  return prisma.pcsProgressEvent.findMany({
    where: {
      workfrontId,
      projectId,
      ...pcsOrgFilter(organizationId),
      ...(options.workItemId && { workItemId: options.workItemId }),
      ...(options.workPackageInstanceId && {
        workPackageInstanceId: options.workPackageInstanceId,
      }),
    },
    orderBy: [{ eventDate: 'desc' }, { createdAt: 'desc' }],
  });
}

export async function createProgressEvent(input: CreateProgressEventInput) {
  await assertPcsProjectAccess(input.projectId, input.organizationId, { requirePcsEnabled: true });

  const wf = await getWorkfront(input.workfrontId, input.organizationId);
  if (wf.projectId !== input.projectId) {
    throw new PcsTenantError('Workfront not found in this project', 'NOT_FOUND');
  }

  const { workItemId, workPackageInstanceId } = await validateProgressTargets(input);

  if (workItemId) {
    await assertWorkItemAssignedToWorkfront(
      input.workfrontId,
      workItemId,
      workPackageInstanceId!,
      input.organizationId
    );
  } else if (workPackageInstanceId) {
    const packageAssignment = await prisma.pcsWorkfrontAssignment.findFirst({
      where: {
        workfrontId: input.workfrontId,
        assignableType: 'work_package_instance',
        assignableId: workPackageInstanceId,
        status: 'active',
        ...pcsOrgFilter(input.organizationId),
      },
    });
    if (!packageAssignment) {
      throw new PcsTenantError(
        'Work Package instance is not assigned to this Workfront',
        'FORBIDDEN'
      );
    }
  }

  if (
    input.percentComplete != null &&
    (input.percentComplete < 0 || input.percentComplete > 100)
  ) {
    throw new PcsTenantError('percentComplete must be between 0 and 100', 'FORBIDDEN');
  }

  const eventDate = parseDate(input.eventDate);

  return prisma.$transaction(async (tx) => {
    const event = await tx.pcsProgressEvent.create({
      data: {
        organizationId: input.organizationId,
        projectId: input.projectId,
        workfrontId: input.workfrontId,
        workItemId,
        workPackageInstanceId,
        eventDate,
        percentComplete: input.percentComplete ?? null,
        note: input.note ?? null,
        reportedById: input.reportedById,
        metadata: input.metadata ?? null,
      },
    });

    if (workItemId && input.percentComplete != null) {
      const pct = clampPercent(input.percentComplete);
      const item = await tx.pcsWorkItem.findUnique({ where: { id: workItemId } });
      const updateData: {
        percentComplete: number;
        actualStart?: Date;
        lifecycleStatus?: string;
      } = { percentComplete: pct };

      if (!item?.actualStart && pct > 0) {
        updateData.actualStart = eventDate;
      }
      if (pct >= 100) {
        updateData.lifecycleStatus = 'completed';
        updateData.actualStart = item?.actualStart ?? eventDate;
      }

      await tx.pcsWorkItem.update({
        where: { id: workItemId },
        data: {
          ...updateData,
          ...(pct >= 100 && { actualFinish: eventDate }),
        },
      });
    }

    return event;
  });
}

export async function getProgressEvent(id: string, organizationId: string) {
  const row = await prisma.pcsProgressEvent.findFirst({
    where: { id, ...pcsOrgFilter(organizationId) },
  });
  if (!row) throw new PcsTenantError('Progress event not found', 'NOT_FOUND');
  return row;
}
