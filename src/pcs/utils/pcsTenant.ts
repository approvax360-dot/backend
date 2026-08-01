import prisma from '../../database';

export class PcsTenantError extends Error {
  constructor(
    message: string,
    public readonly code: 'NOT_FOUND' | 'FORBIDDEN' = 'NOT_FOUND'
  ) {
    super(message);
    this.name = 'PcsTenantError';
  }
}

/** Verify project exists, belongs to org, and optionally has PCS enabled */
export async function assertPcsProjectAccess(
  projectId: string,
  organizationId: string,
  options: { requirePcsEnabled?: boolean } = {}
): Promise<{ id: string; organizationId: string | null; pcsEnabled: boolean }> {
  const project = await prisma.project.findFirst({
    where: { id: projectId, organizationId },
    select: { id: true, organizationId: true, pcsEnabled: true },
  });

  if (!project) {
    throw new PcsTenantError('Project not found', 'NOT_FOUND');
  }

  if (options.requirePcsEnabled && !project.pcsEnabled) {
    throw new PcsTenantError('PCS is not enabled for this project', 'FORBIDDEN');
  }

  return project;
}

/** Scope query filter for PCS entities */
export function pcsOrgFilter(organizationId: string) {
  return { organizationId };
}
