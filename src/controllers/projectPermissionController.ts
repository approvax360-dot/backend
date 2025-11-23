import { Response } from 'express';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';

export const grantProjectAccess = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id: projectId } = req.params;
    const { userIds, role } = req.body; // userIds can be array or single userId

    if (!userIds || !role) {
      res.status(400).json({ error: 'User IDs and role are required' });
      return;
    }

    // Validate role
    const validRoles = ['viewer', 'editor', 'admin'];
    if (!validRoles.includes(role)) {
      res.status(400).json({ error: 'Invalid role. Must be viewer, editor, or admin' });
      return;
    }

    // Check if project exists
    const project = await prisma.project.findUnique({
      where: { id: projectId },
    });

    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }

    // Check if user has permission to grant access (must be creator or admin)
    if (project.createdById !== req.user!.userId && req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Not authorized to grant access to this project' });
      return;
    }

    // Normalize userIds to array
    const userIdArray = Array.isArray(userIds) ? userIds : [userIds];

    // Grant access to each user
    const permissions = await Promise.all(
      userIdArray.map(async (userId: string) => {
        // Check if user exists
        const user = await prisma.user.findUnique({
          where: { id: userId },
        });

        if (!user) {
          throw new Error(`User ${userId} not found`);
        }

        // Upsert permission (create or update)
        return prisma.projectPermission.upsert({
          where: {
            projectId_userId: {
              projectId,
              userId,
            },
          },
          update: {
            role,
            grantedBy: req.user!.userId,
            grantedAt: new Date(),
          },
          create: {
            projectId,
            userId,
            role,
            grantedBy: req.user!.userId,
          },
        });
      })
    );

    res.status(201).json({ permissions });
  } catch (error: any) {
    console.error('Grant project access error:', error);
    res.status(500).json({ error: error.message || 'Failed to grant access' });
  }
};

export const getProjectPermissions = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id: projectId } = req.params;

    // Check if project exists
    const project = await prisma.project.findUnique({
      where: { id: projectId },
    });

    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }

    // Check if user has permission to view permissions
    const hasAccess =
      project.createdById === req.user!.userId ||
      req.user!.role === 'admin' ||
      (await prisma.projectPermission.findUnique({
        where: {
          projectId_userId: {
            projectId,
            userId: req.user!.userId,
          },
        },
      }));

    if (!hasAccess) {
      res.status(403).json({ error: 'Not authorized to view permissions' });
      return;
    }

    const permissions = await prisma.projectPermission.findMany({
      where: { projectId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
          },
        },
        grantedByUser: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
      orderBy: { grantedAt: 'desc' },
    });

    res.json(permissions);
  } catch (error: any) {
    console.error('Get project permissions error:', error);
    res.status(500).json({ error: 'Failed to fetch permissions' });
  }
};

export const revokeProjectAccess = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id: projectId, permissionId } = req.params;

    // Check if project exists
    const project = await prisma.project.findUnique({
      where: { id: projectId },
    });

    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }

    // Check if user has permission to revoke access
    if (project.createdById !== req.user!.userId && req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Not authorized to revoke access' });
      return;
    }

    // Check if permission exists
    const permission = await prisma.projectPermission.findUnique({
      where: { id: permissionId },
    });

    if (!permission || permission.projectId !== projectId) {
      res.status(404).json({ error: 'Permission not found' });
      return;
    }

    // Don't allow revoking creator's access
    if (permission.userId === project.createdById) {
      res.status(400).json({ error: 'Cannot revoke access from project creator' });
      return;
    }

    await prisma.projectPermission.delete({
      where: { id: permissionId },
    });

    res.json({ message: 'Access revoked successfully' });
  } catch (error: any) {
    console.error('Revoke project access error:', error);
    res.status(500).json({ error: 'Failed to revoke access' });
  }
};


