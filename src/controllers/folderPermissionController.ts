import { Response } from 'express';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';

export const grantFolderAccess = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id: folderId } = req.params;
    const { userIds, role } = req.body;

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

    // Check if folder exists
    const folder = await prisma.taskFolder.findUnique({
      where: { id: folderId },
      include: { project: true },
    });

    if (!folder) {
      res.status(404).json({ error: 'Folder not found' });
      return;
    }

    // Check if user has permission to grant access (must be folder creator, project creator, or admin)
    const hasPermission =
      folder.createdById === req.user!.userId ||
      folder.project.createdById === req.user!.userId ||
      req.user!.role === 'admin';

    if (!hasPermission) {
      res.status(403).json({ error: 'Not authorized to grant access to this folder' });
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

        // Upsert permission
        return prisma.folderPermission.upsert({
          where: {
            folderId_userId: {
              folderId,
              userId,
            },
          },
          update: {
            role,
            grantedBy: req.user!.userId,
            grantedAt: new Date(),
          },
          create: {
            folderId,
            userId,
            role,
            grantedBy: req.user!.userId,
          },
        });
      })
    );

    res.status(201).json({ permissions });
  } catch (error: any) {
    console.error('Grant folder access error:', error);
    res.status(500).json({ error: error.message || 'Failed to grant access' });
  }
};

export const getFolderPermissions = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id: folderId } = req.params;

    // Check if folder exists
    const folder = await prisma.taskFolder.findUnique({
      where: { id: folderId },
      include: { project: true },
    });

    if (!folder) {
      res.status(404).json({ error: 'Folder not found' });
      return;
    }

    // Check if user has permission to view permissions
    const hasAccess =
      folder.createdById === req.user!.userId ||
      folder.project.createdById === req.user!.userId ||
      req.user!.role === 'admin' ||
      (await prisma.folderPermission.findUnique({
        where: {
          folderId_userId: {
            folderId,
            userId: req.user!.userId,
          },
        },
      }));

    if (!hasAccess) {
      res.status(403).json({ error: 'Not authorized to view permissions' });
      return;
    }

    const permissions = await prisma.folderPermission.findMany({
      where: { folderId },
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
    console.error('Get folder permissions error:', error);
    res.status(500).json({ error: 'Failed to fetch permissions' });
  }
};

export const revokeFolderAccess = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id: folderId, permissionId } = req.params;

    // Check if folder exists
    const folder = await prisma.taskFolder.findUnique({
      where: { id: folderId },
      include: { project: true },
    });

    if (!folder) {
      res.status(404).json({ error: 'Folder not found' });
      return;
    }

    // Check if user has permission to revoke access
    const hasPermission =
      folder.createdById === req.user!.userId ||
      folder.project.createdById === req.user!.userId ||
      req.user!.role === 'admin';

    if (!hasPermission) {
      res.status(403).json({ error: 'Not authorized to revoke access' });
      return;
    }

    // Check if permission exists
    const permission = await prisma.folderPermission.findUnique({
      where: { id: permissionId },
    });

    if (!permission || permission.folderId !== folderId) {
      res.status(404).json({ error: 'Permission not found' });
      return;
    }

    // Don't allow revoking creator's access
    if (permission.userId === folder.createdById) {
      res.status(400).json({ error: 'Cannot revoke access from folder creator' });
      return;
    }

    await prisma.folderPermission.delete({
      where: { id: permissionId },
    });

    res.json({ message: 'Access revoked successfully' });
  } catch (error: any) {
    console.error('Revoke folder access error:', error);
    res.status(500).json({ error: 'Failed to revoke access' });
  }
};


