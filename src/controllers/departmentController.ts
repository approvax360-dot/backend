import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';

export const getDepartments = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const departments = await prisma.department.findMany({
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

    res.json(departments);
  } catch (error: any) {
    console.error('Get departments error:', error);
    res.status(500).json({ error: 'Failed to fetch departments' });
  }
};

export const createDepartment = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { name, parentId } = req.body;

    if (!name) {
      res.status(400).json({ error: 'Name is required' });
      return;
    }

    const department = await prisma.department.create({
      data: {
        name,
        parentId: parentId || null,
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
    const { name, parentId } = req.body;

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
    });

    if (!existingDept) {
      res.status(404).json({ error: 'Department not found' });
      return;
    }

    const department = await prisma.department.update({
      where: { id },
      data: {
        name,
        parentId: parentId || null,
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
