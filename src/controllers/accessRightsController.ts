import { Response } from 'express';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';
import { getRegisteredResourceTypes } from '../access/policyRegistry';
import { invalidateTaskListCachesForOrg } from '../information/providers/task/taskListCache';

const SCOPES = new Set(['none', 'own', 'all']);
const ACTIONS = new Set(['view', 'create', 'edit', 'delete']);

type CapabilityInput = {
  resourceType: string;
  action: string;
  scope: string;
};

const organizationIdFor = (req: AuthRequest): string | null =>
  req.user?.organizationId ?? null;

const validateCapabilities = (value: unknown): CapabilityInput[] | null => {
  if (!Array.isArray(value)) return null;
  const resources = new Set(getRegisteredResourceTypes());
  const capabilities = value as CapabilityInput[];
  if (
    capabilities.some(
      (item) =>
        !item ||
        !resources.has(item.resourceType) ||
        !ACTIONS.has(item.action) ||
        !SCOPES.has(item.scope),
    )
  ) {
    return null;
  }
  return capabilities;
};

const auditChange = async (
  req: AuthRequest,
  eventType: string,
  metadata: Record<string, unknown>,
): Promise<void> => {
  const organizationId = organizationIdFor(req);
  if (!organizationId) return;
  await prisma.authorizationAudit.create({
    data: {
      organizationId,
      actorId: req.user!.userId,
      eventType,
      metadata: JSON.stringify(metadata),
    },
  });
};

export const getAccessResources = async (_req: AuthRequest, res: Response): Promise<void> => {
  res.json(
    getRegisteredResourceTypes().map((resourceType) => ({
      resourceType,
      actions: Array.from(ACTIONS),
      scopes: Array.from(SCOPES),
    })),
  );
};

export const listAccessProfiles = async (req: AuthRequest, res: Response): Promise<void> => {
  const organizationId = organizationIdFor(req);
  if (!organizationId) {
    res.status(400).json({ error: 'Organization context is required' });
    return;
  }
  const profiles = await prisma.accessProfile.findMany({
    where: { organizationId, active: true },
    include: {
      capabilities: { orderBy: [{ resourceType: 'asc' }, { action: 'asc' }] },
      _count: { select: { memberships: true } },
    },
    orderBy: [{ isSystem: 'desc' }, { name: 'asc' }],
  });
  res.json(profiles);
};

export const createAccessProfile = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = organizationIdFor(req);
    const { name, description, capabilities: rawCapabilities } = req.body;
    const capabilities = validateCapabilities(rawCapabilities);
    if (!organizationId || !name || !capabilities) {
      res.status(400).json({ error: 'Name and valid capabilities are required' });
      return;
    }

    const profile = await prisma.$transaction(async (tx) => {
      const created = await tx.accessProfile.create({
        data: { organizationId, name: String(name).trim(), description },
      });
      for (const capability of capabilities) {
        await tx.accessProfileCapability.create({
          data: { profileId: created.id, ...capability },
        });
      }
      return tx.accessProfile.findUnique({
        where: { id: created.id },
        include: { capabilities: true, _count: { select: { memberships: true } } },
      });
    });
    await auditChange(req, 'profile_change', { operation: 'create', profileId: profile?.id });
    invalidateTaskListCachesForOrg(organizationId);
    res.status(201).json(profile);
  } catch (error: any) {
    if (error?.code === 'P2002') {
      res.status(409).json({ error: 'An access profile with this name already exists' });
      return;
    }
    console.error('Create access profile error:', error);
    res.status(500).json({ error: 'Failed to create access profile' });
  }
};

export const updateAccessProfile = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = organizationIdFor(req);
    const { id } = req.params;
    const { name, description, capabilities: rawCapabilities } = req.body;
    const capabilities = validateCapabilities(rawCapabilities);
    if (!organizationId || !name || !capabilities) {
      res.status(400).json({ error: 'Name and valid capabilities are required' });
      return;
    }
    const existing = await prisma.accessProfile.findFirst({ where: { id, organizationId } });
    if (!existing) {
      res.status(404).json({ error: 'Access profile not found' });
      return;
    }

    const profile = await prisma.$transaction(async (tx) => {
      await tx.accessProfile.update({
        where: { id },
        data: { name: String(name).trim(), description },
      });
      await tx.accessProfileCapability.deleteMany({ where: { profileId: id } });
      for (const capability of capabilities) {
        await tx.accessProfileCapability.create({ data: { profileId: id, ...capability } });
      }
      return tx.accessProfile.findUnique({
        where: { id },
        include: { capabilities: true, _count: { select: { memberships: true } } },
      });
    });
    await auditChange(req, 'profile_change', { operation: 'update', profileId: id });
    invalidateTaskListCachesForOrg(organizationId);
    res.json(profile);
  } catch (error) {
    console.error('Update access profile error:', error);
    res.status(500).json({ error: 'Failed to update access profile' });
  }
};

export const deleteAccessProfile = async (req: AuthRequest, res: Response): Promise<void> => {
  const organizationId = organizationIdFor(req);
  const profile = await prisma.accessProfile.findFirst({
    where: { id: req.params.id, organizationId: organizationId ?? undefined },
    include: { _count: { select: { memberships: true } } },
  });
  if (!profile) {
    res.status(404).json({ error: 'Access profile not found' });
    return;
  }
  if (profile.isSystem || profile._count.memberships > 0) {
    res.status(409).json({
      error: profile.isSystem
        ? 'System profiles cannot be deleted'
        : 'Remove all profile memberships before deleting it',
    });
    return;
  }
  await prisma.accessProfile.update({ where: { id: profile.id }, data: { active: false } });
  await auditChange(req, 'profile_change', { operation: 'archive', profileId: profile.id });
  invalidateTaskListCachesForOrg(organizationId);
  res.status(204).send();
};

export const listDepartmentMemberships = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  const organizationId = organizationIdFor(req);
  const department = await prisma.department.findFirst({
    where: { id: req.params.departmentId, organizationId: organizationId ?? undefined },
    select: { id: true },
  });
  if (!department) {
    res.status(404).json({ error: 'Department not found' });
    return;
  }
  const memberships = await prisma.departmentMembership.findMany({
    where: { organizationId: organizationId!, departmentId: department.id },
    include: {
      user: { select: { id: true, name: true, email: true, active: true } },
      department: { select: { id: true, name: true } },
      accessProfile: { select: { id: true, name: true } },
      overrides: true,
    },
    orderBy: [{ isPrimary: 'desc' }, { user: { name: 'asc' } }],
  });
  res.json(memberships);
};

export const upsertDepartmentMemberships = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const organizationId = organizationIdFor(req);
    const { departmentId, userIds, accessProfileId, isPrimary = false } = req.body;
    if (
      !organizationId ||
      !departmentId ||
      !accessProfileId ||
      !Array.isArray(userIds) ||
      userIds.length === 0
    ) {
      res.status(400).json({ error: 'Department, profile, and at least one user are required' });
      return;
    }

    const [department, profile, users] = await Promise.all([
      prisma.department.findFirst({ where: { id: departmentId, organizationId } }),
      prisma.accessProfile.findFirst({
        where: { id: accessProfileId, organizationId, active: true },
      }),
      prisma.user.findMany({
        where: { id: { in: userIds }, organizationId },
        select: { id: true },
      }),
    ]);
    if (!department || !profile || users.length !== new Set(userIds).size) {
      res.status(400).json({ error: 'All users, departments, and profiles must belong to the organization' });
      return;
    }

    const memberships = await prisma.$transaction(async (tx) => {
      const results = [];
      for (const user of users) {
        if (isPrimary) {
          await tx.departmentMembership.updateMany({
            where: { userId: user.id, organizationId },
            data: { isPrimary: false },
          });
          await tx.user.update({ where: { id: user.id }, data: { departmentId } });
        }
        results.push(
          await tx.departmentMembership.upsert({
            where: { userId_departmentId: { userId: user.id, departmentId } },
            create: {
              organizationId,
              userId: user.id,
              departmentId,
              accessProfileId,
              isPrimary,
              grantedById: req.user!.userId,
            },
            update: { accessProfileId, ...(isPrimary ? { isPrimary: true } : {}) },
          }),
        );
      }
      return results;
    });
    await auditChange(req, 'membership_change', {
      operation: 'upsert',
      departmentId,
      accessProfileId,
      userIds,
      isPrimary,
    });
    invalidateTaskListCachesForOrg(organizationId);
    res.json(memberships);
  } catch (error) {
    console.error('Upsert department membership error:', error);
    res.status(500).json({ error: 'Failed to update department memberships' });
  }
};

export const updateMembership = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = organizationIdFor(req);
    const { accessProfileId, isPrimary, overrides } = req.body;
    const membership = await prisma.departmentMembership.findFirst({
      where: { id: req.params.id, organizationId: organizationId ?? undefined },
    });
    const profile = await prisma.accessProfile.findFirst({
      where: { id: accessProfileId, organizationId: organizationId ?? undefined, active: true },
    });
    const validatedOverrides = overrides === undefined ? undefined : validateCapabilities(overrides);
    if (!membership || !profile || (overrides !== undefined && !validatedOverrides)) {
      res.status(400).json({ error: 'Membership, profile, or overrides are invalid' });
      return;
    }

    const result = await prisma.$transaction(async (tx) => {
      if (isPrimary === true) {
        await tx.departmentMembership.updateMany({
          where: { userId: membership.userId, organizationId: organizationId! },
          data: { isPrimary: false },
        });
        await tx.user.update({
          where: { id: membership.userId },
          data: { departmentId: membership.departmentId },
        });
      }
      await tx.departmentMembership.update({
        where: { id: membership.id },
        data: { accessProfileId, ...(isPrimary !== undefined ? { isPrimary } : {}) },
      });
      if (validatedOverrides) {
        await tx.membershipCapabilityOverride.deleteMany({
          where: { membershipId: membership.id },
        });
        for (const override of validatedOverrides) {
          await tx.membershipCapabilityOverride.create({
            data: {
              membershipId: membership.id,
              ...override,
              createdById: req.user!.userId,
            },
          });
        }
      }
      return tx.departmentMembership.findUnique({
        where: { id: membership.id },
        include: { accessProfile: true, overrides: true },
      });
    });
    await auditChange(req, 'membership_change', {
      operation: 'update',
      membershipId: membership.id,
    });
    invalidateTaskListCachesForOrg(organizationId);
    res.json(result);
  } catch (error) {
    console.error('Update membership error:', error);
    res.status(500).json({ error: 'Failed to update membership' });
  }
};

export const deleteMembership = async (req: AuthRequest, res: Response): Promise<void> => {
  const organizationId = organizationIdFor(req);
  const membership = await prisma.departmentMembership.findFirst({
    where: { id: req.params.id, organizationId: organizationId ?? undefined },
  });
  if (!membership) {
    res.status(404).json({ error: 'Membership not found' });
    return;
  }
  if (membership.isPrimary) {
    res.status(409).json({ error: 'Select another primary department before removing this membership' });
    return;
  }
  await prisma.departmentMembership.delete({ where: { id: membership.id } });
  await auditChange(req, 'membership_change', {
    operation: 'delete',
    membershipId: membership.id,
  });
  invalidateTaskListCachesForOrg(organizationId);
  res.status(204).send();
};

export const getEffectiveUserAccess = async (req: AuthRequest, res: Response): Promise<void> => {
  const organizationId = organizationIdFor(req);
  const user = await prisma.user.findFirst({
    where: { id: req.params.userId, organizationId: organizationId ?? undefined },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      additionalRoles: true,
      departmentId: true,
      departmentMemberships: {
        include: {
          department: { select: { id: true, name: true } },
          accessProfile: { include: { capabilities: true } },
          overrides: true,
        },
      },
    },
  });
  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  res.json(user);
};

export const listAuthorizationAudit = async (req: AuthRequest, res: Response): Promise<void> => {
  const organizationId = organizationIdFor(req);
  const take = Math.min(Math.max(Number(req.query.limit) || 100, 1), 250);
  const events = await prisma.authorizationAudit.findMany({
    where: { organizationId: organizationId ?? undefined },
    include: { actor: { select: { id: true, name: true, email: true } } },
    orderBy: { createdAt: 'desc' },
    take,
  });
  res.json(events);
};
