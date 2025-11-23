import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';

// Get all unique roles currently in use
export const getRoles = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    // Get distinct roles from users
    const users = await prisma.user.findMany({
      select: {
        role: true,
      },
      distinct: ['role'],
    });

    const roles = users.map((u) => u.role).filter(Boolean);

    // Also include standard roles that might not be in use yet
    const standardRoles = [
      'admin',
      'creator',
      'hod',
      'cfo',
      'assignee',
      'reception',
      'accounts',
      'director',
    ];

    // Combine and deduplicate
    const allRoles = Array.from(new Set([...standardRoles, ...roles]));

    res.json(allRoles.sort());
  } catch (error: any) {
    console.error('Get roles error:', error);
    res.status(500).json({ error: 'Failed to fetch roles' });
  }
};

// Get role usage statistics
export const getRoleStats = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const users = await prisma.user.groupBy({
      by: ['role'],
      _count: {
        role: true,
      },
      where: {
        active: true,
      },
    });

    const stats = users.map((item) => ({
      role: item.role,
      count: item._count.role,
    }));

    res.json(stats);
  } catch (error: any) {
    console.error('Get role stats error:', error);
    res.status(500).json({ error: 'Failed to fetch role statistics' });
  }
};

// Create a new role (validate and allow)
export const createRole = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { name } = req.body;

    if (!name || typeof name !== 'string') {
      res.status(400).json({ error: 'Role name is required' });
      return;
    }

    // Validate role name format (lowercase, alphanumeric, underscores, hyphens)
    const roleName = name.toLowerCase().trim();
    if (!/^[a-z0-9_-]+$/.test(roleName)) {
      res.status(400).json({
        error: 'Role name must contain only lowercase letters, numbers, underscores, and hyphens',
      });
      return;
    }

    // Check if role already exists (by checking if any user has it)
    const existingUsers = await prisma.user.findFirst({
      where: { role: roleName },
    });

    if (existingUsers) {
      res.status(400).json({ error: 'Role already exists' });
      return;
    }

    // Role is created implicitly when first user is assigned
    // For now, we just validate and return success
    res.status(201).json({ message: 'Role created successfully', role: roleName });
  } catch (error: any) {
    console.error('Create role error:', error);
    res.status(500).json({ error: 'Failed to create role' });
  }
};

// Update a role (rename all users with old role to new role)
export const updateRole = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { oldRole } = req.params;
    const { newRole } = req.body;

    if (!oldRole || !newRole || typeof newRole !== 'string') {
      res.status(400).json({ error: 'Old role and new role are required' });
      return;
    }

    // Validate new role name format
    const roleName = newRole.toLowerCase().trim();
    if (!/^[a-z0-9_-]+$/.test(roleName)) {
      res.status(400).json({
        error: 'Role name must contain only lowercase letters, numbers, underscores, and hyphens',
      });
      return;
    }

    // Prevent renaming 'admin' role for security
    if (oldRole === 'admin') {
      res.status(400).json({ error: 'Cannot rename the admin role' });
      return;
    }

    // Check if new role already exists with different users
    const newRoleUsers = await prisma.user.findFirst({
      where: { role: roleName },
    });

    if (newRoleUsers && roleName !== oldRole) {
      res.status(400).json({ error: 'New role name already exists' });
      return;
    }

    // Update all users with old role to new role
    const result = await prisma.user.updateMany({
      where: { role: oldRole },
      data: { role: roleName },
    });

    res.json({
      message: 'Role updated successfully',
      oldRole,
      newRole: roleName,
      usersUpdated: result.count,
    });
  } catch (error: any) {
    console.error('Update role error:', error);
    res.status(500).json({ error: 'Failed to update role' });
  }
};

// Delete a role (only if no users have it)
export const deleteRole = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { role } = req.params;

    if (!role) {
      res.status(400).json({ error: 'Role name is required' });
      return;
    }

    // Prevent deleting 'admin' role
    if (role === 'admin') {
      res.status(400).json({ error: 'Cannot delete the admin role' });
      return;
    }

    // Check if any users have this role
    const usersWithRole = await prisma.user.findFirst({
      where: { role },
    });

    if (usersWithRole) {
      const count = await prisma.user.count({
        where: { role },
      });
      res.status(400).json({
        error: `Cannot delete role. ${count} user(s) currently have this role. Please reassign users before deleting.`,
        userCount: count,
      });
      return;
    }

    // Role doesn't exist or has no users, so it's effectively deleted
    res.json({ message: 'Role deleted successfully', role });
  } catch (error: any) {
    console.error('Delete role error:', error);
    res.status(500).json({ error: 'Failed to delete role' });
  }
};

