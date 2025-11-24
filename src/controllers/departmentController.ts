import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { buildOrganizationFilter, verifyOrganizationAccess } from '../utils/organizationFilter';

export const getDepartments = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgFilter = buildOrganizationFilter(req);
    const { includeDiscontinued } = req.query;
    
    const departments = await prisma.department.findMany({
      where: orgFilter,
      include: {
        parent: {
          select: {
            id: true,
            name: true,
          },
        },
        children: {
          select: {
            id: true,
            name: true,
          },
        },
        _count: {
          select: {
            users: true,
            tasks: true,
          },
        },
      },
      orderBy: { name: 'asc' },
    });

    // Filter out discontinued departments on the application level
    // This handles cases where the field doesn't exist yet in MongoDB documents
    const filteredDepartments = includeDiscontinued === 'true' 
      ? departments 
      : departments.filter((dept: any) => !dept.isDiscontinued);

    res.json(filteredDepartments);
  } catch (error: any) {
    console.error('Get departments error:', error);
    res.status(500).json({ error: 'Failed to fetch departments' });
  }
};

export const createDepartment = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { name, parentId, isDiscontinued } = req.body;
    const orgId = req.user?.organizationId;

    if (!name) {
      res.status(400).json({ error: 'Name is required' });
      return;
    }

    if (!orgId && !req.user?.isSuperAdmin) {
      res.status(403).json({ error: 'Organization required to create department' });
      return;
    }

    // If parentId is provided, verify it belongs to the same organization
    if (parentId && orgId) {
      const parent = await prisma.department.findUnique({
        where: { id: parentId },
        select: { organizationId: true },
      });
      
      if (parent && parent.organizationId !== orgId) {
        res.status(403).json({ error: 'Parent department must belong to the same organization' });
        return;
      }
    }

    const department = await prisma.department.create({
      data: {
        name,
        parentId: parentId || null,
        organizationId: orgId || undefined,
        isDiscontinued: isDiscontinued || false,
      },
      include: {
        parent: {
          select: {
            id: true,
            name: true,
          },
        },
        children: {
          select: {
            id: true,
            name: true,
          },
        },
        _count: {
          select: {
            users: true,
            tasks: true,
          },
        },
      },
    });

    res.status(201).json(department);
  } catch (error: any) {
    console.error('Create department error:', error);
    res.status(500).json({ error: 'Failed to create department' });
  }
};

export const updateDepartment = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, parentId, isDiscontinued } = req.body;

    if (!name) {
      res.status(400).json({ error: 'Name is required' });
      return;
    }

    // Prevent circular reference (department cannot be its own parent)
    if (parentId === id) {
      res.status(400).json({ error: 'Department cannot be its own parent' });
      return;
    }

    // Check for circular reference: if parentId is set, ensure it's not a descendant
    if (parentId) {
      const checkCircular = async (deptId: string, targetId: string): Promise<boolean> => {
        const dept = await prisma.department.findUnique({
          where: { id: deptId },
          select: { parentId: true },
        });

        if (!dept || !dept.parentId) {
          return false;
        }

        if (dept.parentId === targetId) {
          return true; // Circular reference found
        }

        return checkCircular(dept.parentId, targetId);
      };

      const hasCircularRef = await checkCircular(parentId, id);
      if (hasCircularRef) {
        res.status(400).json({
          error: 'Cannot set parent: this would create a circular reference in the department hierarchy',
        });
        return;
      }
    }

    // Check if department exists
    const existingDept = await prisma.department.findUnique({
      where: { id },
      select: { organizationId: true },
    });

    if (!existingDept) {
      res.status(404).json({ error: 'Department not found' });
      return;
    }

    // Verify organization access
    const hasAccess = await verifyOrganizationAccess(req, existingDept.organizationId);
    if (!hasAccess) {
      res.status(403).json({ error: 'Access denied: Department belongs to a different organization' });
      return;
    }

    // If parentId is provided, verify it belongs to the same organization
    if (parentId && existingDept.organizationId) {
      const parent = await prisma.department.findUnique({
        where: { id: parentId },
        select: { organizationId: true },
      });
      
      if (parent && parent.organizationId !== existingDept.organizationId) {
        res.status(403).json({ error: 'Parent department must belong to the same organization' });
        return;
      }
    }

    const updateData: any = {
      name,
      parentId: parentId || null,
    };
    
    if (isDiscontinued !== undefined) {
      updateData.isDiscontinued = isDiscontinued;
    }

    const department = await prisma.department.update({
      where: { id },
      data: updateData,
      include: {
        parent: {
          select: {
            id: true,
            name: true,
          },
        },
        children: {
          select: {
            id: true,
            name: true,
          },
        },
        _count: {
          select: {
            users: true,
            tasks: true,
          },
        },
      },
    });

    res.json(department);
  } catch (error: any) {
    console.error('Update department error:', error);
    // Provide more specific error messages
    if (error.code === 'P2002') {
      res.status(400).json({ error: 'Department name already exists' });
    } else if (error.code === 'P2025') {
      res.status(404).json({ error: 'Department not found' });
    } else {
      res.status(500).json({ error: error.message || 'Failed to update department' });
    }
  }
};

export const deleteDepartment = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    // Check if department has users or tasks
    const department = await prisma.department.findUnique({
      where: { id },
      include: {
        _count: {
          select: {
            users: true,
            tasks: true,
            children: true,
          },
        },
      },
    });

    if (!department) {
      res.status(404).json({ error: 'Department not found' });
      return;
    }

    // Verify organization access
    const hasAccess = await verifyOrganizationAccess(req, department.organizationId);
    if (!hasAccess) {
      res.status(403).json({ error: 'Access denied: Department belongs to a different organization' });
      return;
    }

    if (department._count.users > 0) {
      res.status(400).json({ error: 'Cannot delete department with assigned users' });
      return;
    }

    if (department._count.tasks > 0) {
      res.status(400).json({ error: 'Cannot delete department with assigned tasks' });
      return;
    }

    if (department._count.children > 0) {
      res.status(400).json({ error: 'Cannot delete department with child departments' });
      return;
    }

    await prisma.department.delete({
      where: { id },
    });

    res.json({ message: 'Department deleted successfully' });
  } catch (error: any) {
    console.error('Delete department error:', error);
    res.status(500).json({ error: 'Failed to delete department' });
  }
};
