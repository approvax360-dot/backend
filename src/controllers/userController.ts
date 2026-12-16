import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { checkUserLimit } from '../services/userLimitService';
import { buildOrganizationFilter, verifyOrganizationAccess } from '../utils/organizationFilter';
import { hashPassword } from '../utils/password';
import {
  buildCacheKey,
  fingerprintQuery,
  invalidateLookupUsersForOrg,
  moduleReadCache,
  TAB_NS,
} from '../information/cache/tabCache';

/** Assignee / form picker fields — never password or heavy membership trees. */
const USER_LOOKUP_SELECT = {
  id: true,
  name: true,
  email: true,
  role: true,
  additionalRoles: true,
  departmentId: true,
  active: true,
  createdAt: true,
  updatedAt: true,
  department: {
    select: {
      id: true,
      name: true,
    },
  },
} as const;

/** Admin panel needs memberships; only when explicitly requested. */
const USER_ADMIN_MEMBERSHIPS_SELECT = {
  departmentMemberships: {
    include: {
      department: { select: { id: true, name: true } },
      accessProfile: { select: { id: true, name: true } },
      overrides: true,
    },
  },
} as const;

export const getUsers = async (req: AuthRequest, res: Response): Promise<void> => {
  // Set CORS headers before any response
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, Accept, Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }

  try {
    const orgFilter = buildOrganizationFilter(req);
    const includeInactive = req.query.includeInactive === 'true';
    // Admin user management (`includeInactive`) or explicit flag — not every admin form open.
    const includeMemberships =
      req.query.includeMemberships === 'true' || includeInactive;

    const where: Record<string, unknown> = {
      ...orgFilter,
    };

    // Indexed filter: organizationId + active (see User @@index)
    if (!includeInactive) {
      where.active = true;
    }

    const orgId =
      (orgFilter as { organizationId?: string }).organizationId ??
      req.user?.organizationId ??
      null;
    const cacheKey = buildCacheKey(
      TAB_NS.lookupUsers,
      orgId,
      fingerprintQuery([includeInactive, includeMemberships]),
    );

    const users = await moduleReadCache.getOrLoad(
      cacheKey,
      async () =>
        prisma.user.findMany({
          where,
          select: {
            ...USER_LOOKUP_SELECT,
            ...(includeMemberships ? USER_ADMIN_MEMBERSHIPS_SELECT : {}),
          },
          orderBy: { createdAt: 'desc' },
        }),
      { route: 'GET /users', orgId },
    );

    res.json(users);
  } catch (error: any) {
    console.error('Get users error:', error);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
};

export const getUserById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        additionalRoles: true,
        departmentId: true,
        organizationId: true,
        active: true,
        createdAt: true,
        updatedAt: true,
        department: {
          select: {
            id: true,
            name: true,
          },
        },
        ...(req.user?.role === 'admin'
          ? {
              departmentMemberships: {
                include: {
                  department: { select: { id: true, name: true } },
                  accessProfile: { select: { id: true, name: true } },
                  overrides: true,
                },
              },
            }
          : {}),
      },
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // Verify organization access
    const hasAccess = await verifyOrganizationAccess(req, user.organizationId);
    if (!hasAccess) {
      res.status(403).json({ error: 'Access denied: User belongs to a different organization' });
      return;
    }

    res.json(user);
  } catch (error: any) {
    console.error('Get user error:', error);
    res.status(500).json({ error: 'Failed to fetch user' });
  }
};

export const createUser = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const {
      name,
      email,
      password,
      role,
      additionalRoles,
      departmentId,
      active,
      departmentMemberships,
    } = req.body;

    if (!name || !email || !password) {
      res.status(400).json({ error: 'Name, email, and password are required' });
      return;
    }

    if (typeof password !== 'string' || password.length < 8) {
      res.status(400).json({ error: 'Password must be at least 8 characters long' });
      return;
    }

    // Check if user already exists
    const existingUser = await prisma.user.findUnique({
      where: { email },
    });

    if (existingUser) {
      res.status(400).json({ error: 'User already exists' });
      return;
    }

    // Determine organizationId
    // Priority: 1) Current user's organization, 2) Default org
    let finalOrganizationId = req.user?.organizationId;

    if (!finalOrganizationId) {
      // Fallback to default organization
      const defaultOrg = await prisma.organization.findFirst({
        where: { slug: 'eagleeye-test-account' },
      });
      finalOrganizationId = defaultOrg?.id;
    }

    if (!finalOrganizationId) {
      res.status(400).json({ error: 'No organization available. Please contact support.' });
      return;
    }

    // ✅ CHECK SUBSCRIPTION LIMITS BEFORE CREATING USER
    const limitCheck = await checkUserLimit(finalOrganizationId);
    
    if (!limitCheck.canAdd) {
      res.status(403).json({ 
        error: 'User limit reached',
        message: limitCheck.message,
        currentCount: limitCheck.currentCount,
        maxUsers: limitCheck.maxUsers,
        remaining: limitCheck.remaining,
        upgradeRequired: true,
      });
      return;
    }

    // Verify organization exists and is active
    const organization = await prisma.organization.findUnique({
      where: { id: finalOrganizationId },
    });

    if (!organization) {
      res.status(400).json({ error: 'Invalid organization' });
      return;
    }

    if (organization.status !== 'active') {
      res.status(403).json({ error: 'Organization is not active' });
      return;
    }

    const passwordHash = await hashPassword(password);

    const requestedMemberships = Array.isArray(departmentMemberships)
      ? departmentMemberships
      : [];
    const referencedDepartmentIds = Array.from(
      new Set([
        ...(departmentId ? [departmentId] : []),
        ...requestedMemberships.map((item: any) => item.departmentId).filter(Boolean),
      ]),
    ) as string[];
    const referencedProfileIds = Array.from(
      new Set(requestedMemberships.map((item: any) => item.accessProfileId).filter(Boolean)),
    ) as string[];
    const [validDepartments, validProfiles] = await Promise.all([
      prisma.department.findMany({
        where: { id: { in: referencedDepartmentIds }, organizationId: finalOrganizationId },
        select: { id: true },
      }),
      prisma.accessProfile.findMany({
        where: { id: { in: referencedProfileIds }, organizationId: finalOrganizationId, active: true },
        select: { id: true },
      }),
    ]);
    if (
      validDepartments.length !== referencedDepartmentIds.length ||
      validProfiles.length !== referencedProfileIds.length
    ) {
      res.status(400).json({ error: 'Department memberships must belong to this organization' });
      return;
    }

    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          name,
          email,
          password: passwordHash,
          role: role || 'assignee',
          additionalRoles: Array.isArray(additionalRoles) ? additionalRoles : [],
          departmentId,
          organizationId: finalOrganizationId,
          active: active !== undefined ? active : true,
        },
      });

      let memberships = requestedMemberships;
      if (memberships.length === 0 && departmentId) {
        const compatibilityProfile = await tx.accessProfile.findFirst({
          where: {
            organizationId: finalOrganizationId,
            legacyRole: role || 'assignee',
            active: true,
          },
        });
        if (compatibilityProfile) {
          memberships = [{
            departmentId,
            accessProfileId: compatibilityProfile.id,
            isPrimary: true,
          }];
        }
      }
      for (const membership of memberships) {
        await tx.departmentMembership.create({
          data: {
            organizationId: finalOrganizationId,
            userId: created.id,
            departmentId: membership.departmentId,
            accessProfileId: membership.accessProfileId,
            isPrimary: membership.departmentId === departmentId || membership.isPrimary === true,
            grantedById: req.user!.userId,
          },
        });
      }

      return tx.user.findUnique({
        where: { id: created.id },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          additionalRoles: true,
          departmentId: true,
          organizationId: true,
          active: true,
          createdAt: true,
          updatedAt: true,
          departmentMemberships: {
            include: {
              department: { select: { id: true, name: true } },
              accessProfile: { select: { id: true, name: true } },
            },
          },
        },
      });
    });

    invalidateLookupUsersForOrg(user?.organizationId ?? finalOrganizationId ?? req.user?.organizationId);
    res.status(201).json(user);
  } catch (error: any) {
    console.error('Create user error:', error);
    res.status(500).json({ error: 'Failed to create user' });
  }
};

export const updateUser = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const {
      name,
      email,
      role,
      additionalRoles,
      departmentId,
      active,
      password,
      departmentMemberships,
    } = req.body;

    // First, verify the user exists and belongs to the same organization
    // Also get the old departmentId to update related tasks
    const existingUser = await prisma.user.findUnique({
      where: { id },
      select: { 
        organizationId: true,
        departmentId: true, // Get old departmentId
      },
    });

    if (!existingUser) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // Verify organization access
    const hasAccess = await verifyOrganizationAccess(req, existingUser.organizationId);
    if (!hasAccess) {
      res.status(403).json({ error: 'Access denied: User belongs to a different organization' });
      return;
    }

    const updateData: any = {};
    if (name !== undefined) updateData.name = name;
    if (email !== undefined) updateData.email = email;
    if (role !== undefined) updateData.role = role;
    if (additionalRoles !== undefined) {
      updateData.additionalRoles = Array.isArray(additionalRoles) ? additionalRoles : [];
    }
    if (departmentId !== undefined) updateData.departmentId = departmentId;
    if (active !== undefined) updateData.active = active;
    if (password !== undefined && password !== '') {
      if (typeof password !== 'string' || password.length < 8) {
        res.status(400).json({ error: 'Password must be at least 8 characters long' });
        return;
      }
      updateData.password = await hashPassword(password);
      updateData.tokenVersion = { increment: 1 };
    }

    // Update user and related tasks in a transaction
    const result = await prisma.$transaction(async (tx) => {
      // Update the user
      const user = await tx.user.update({
        where: { id },
        data: updateData,
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          additionalRoles: true,
          departmentId: true,
          active: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      if (Array.isArray(departmentMemberships)) {
        const departmentIds = departmentMemberships.map((item: any) => item.departmentId);
        const profileIds = departmentMemberships.map((item: any) => item.accessProfileId);
        const [departmentCount, profileCount] = await Promise.all([
          tx.department.count({
            where: { id: { in: departmentIds }, organizationId: existingUser.organizationId ?? undefined },
          }),
          tx.accessProfile.count({
            where: { id: { in: profileIds }, organizationId: existingUser.organizationId ?? undefined, active: true },
          }),
        ]);
        if (
          departmentCount !== new Set(departmentIds).size ||
          profileCount !== new Set(profileIds).size
        ) {
          throw new Error('Invalid department membership');
        }
        await tx.departmentMembership.deleteMany({ where: { userId: id } });
        for (const membership of departmentMemberships) {
          await tx.departmentMembership.create({
            data: {
              organizationId: existingUser.organizationId!,
              userId: id,
              departmentId: membership.departmentId,
              accessProfileId: membership.accessProfileId,
              isPrimary: membership.departmentId === departmentId || membership.isPrimary === true,
              grantedById: req.user!.userId,
            },
          });
        }
      }

      // If department changed, update related tasks
      if (departmentId !== undefined && 
          departmentId !== existingUser.departmentId && 
          existingUser.departmentId) {
        // Update tasks assigned to this user where:
        // - assigneeType is 'user' (not 'department')
        // - task's departmentId matches the old department
        await tx.task.updateMany({
          where: {
            assigneeId: id,
            assigneeType: 'user',
            departmentId: existingUser.departmentId, // Old department
          },
          data: {
            departmentId: departmentId || null, // New department (or null if removed)
          },
        });
      }

      return user;
    });

    invalidateLookupUsersForOrg(existingUser.organizationId ?? req.user?.organizationId);
    res.json(result);
  } catch (error: any) {
    console.error('Update user error:', error);
    res.status(500).json({ error: 'Failed to update user' });
  }
};

export const deleteUser = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    // Prevent deleting yourself
    if (id === req.user!.userId) {
      res.status(400).json({ error: 'Cannot delete your own account' });
      return;
    }

    // Check if user exists
    const user = await prisma.user.findUnique({
      where: { id },
      select: { id: true, name: true, email: true, organizationId: true },
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // Verify organization access
    const hasAccess = await verifyOrganizationAccess(req, user.organizationId);
    if (!hasAccess) {
      res.status(403).json({ error: 'Access denied: User belongs to a different organization' });
      return;
    }

    // Check for related records that would prevent deletion
    const [
      createdTasksCount,
      assignedTasksCount,
      commentsCount,
      activitiesCount,
      attachmentsCount,
    ] = await Promise.all([
      prisma.task.count({ where: { creatorId: id } }),
      prisma.task.count({ where: { assigneeId: id } }),
      prisma.comment.count({ where: { userId: id } }),
      (prisma as any).taskActivity.count({ where: { userId: id } }),
      prisma.attachment.count({ where: { userId: id } }),
    ]);

    // If user has related records, deactivate instead of delete
    if (createdTasksCount > 0 || assignedTasksCount > 0 || commentsCount > 0 || activitiesCount > 0 || attachmentsCount > 0) {
      // Deactivate the user instead of deleting
      await prisma.user.update({
        where: { id },
        data: { active: false },
      });

      invalidateLookupUsersForOrg(user.organizationId ?? req.user?.organizationId);
      res.json({ 
        message: 'User deactivated successfully (cannot delete user with related records)',
        deactivated: true,
        relatedRecords: {
          createdTasks: createdTasksCount,
          assignedTasks: assignedTasksCount,
          comments: commentsCount,
          activities: activitiesCount,
          attachments: attachmentsCount,
        }
      });
      return;
    }

    // Safe to delete - no related records
    await prisma.user.delete({
      where: { id },
    });

    invalidateLookupUsersForOrg(user.organizationId ?? req.user?.organizationId);
    res.json({ message: 'User deleted successfully' });
  } catch (error: any) {
    console.error('Delete user error:', error);
    console.error('Error details:', error.message, error.code, error.meta);
    
    // Handle specific MongoDB errors
    if (error.code === 'P2003') {
      res.status(400).json({ 
        error: 'Cannot delete user: User has related records. User has been deactivated instead.',
        details: 'This user has tasks, comments, or other records associated with them.'
      });
      return;
    }

    res.status(500).json({ 
      error: 'Failed to delete user',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};
