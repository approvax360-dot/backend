import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';

// Get all folders for a project
export const getFoldersByProject = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { projectId } = req.params;

    const folders = await prisma.documentFolder.findMany({
      where: {
        projectId,
        isArchived: false,
      },
      include: {
        department: {
          select: {
            id: true,
            name: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        _count: {
          select: {
            documents: true,
          },
        },
      },
      orderBy: {
        name: 'asc',
      },
    });

    res.json(folders);
  } catch (error: any) {
    console.error('Get folders error:', error);
    res.status(500).json({ error: 'Failed to fetch folders' });
  }
};

// Get folder by ID
export const getFolderById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const folder = await prisma.documentFolder.findUnique({
      where: { id },
      include: {
        department: {
          select: {
            id: true,
            name: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        documents: {
          select: {
            id: true,
            title: true,
            sequenceNumber: true,
            status: true,
            meetingDate: true,
            createdAt: true,
          },
          orderBy: {
            sequenceNumber: 'desc',
          },
        },
      },
    });

    if (!folder) {
      res.status(404).json({ error: 'Folder not found' });
      return;
    }

    res.json(folder);
  } catch (error: any) {
    console.error('Get folder error:', error);
    res.status(500).json({ error: 'Failed to fetch folder' });
  }
};

// Create folder
export const createFolder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { projectId, departmentId, name, description, color } = req.body;

    if (!projectId || !name) {
      res.status(400).json({ error: 'Project ID and name are required' });
      return;
    }

    // Check if folder with same name exists in project
    const existing = await prisma.documentFolder.findUnique({
      where: {
        projectId_name: {
          projectId,
          name,
        },
      },
    });

    if (existing) {
      res.status(400).json({ error: 'Folder with this name already exists in this project' });
      return;
    }

    const folder = await prisma.documentFolder.create({
      data: {
        projectId,
        departmentId: departmentId || null,
        name,
        description: description || null,
        color: color || null,
        createdById: req.user!.userId,
      },
      include: {
        department: {
          select: {
            id: true,
            name: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    res.status(201).json(folder);
  } catch (error: any) {
    console.error('Create folder error:', error);
    if (error.code === 'P2002') {
      res.status(400).json({ error: 'Folder with this name already exists in this project' });
      return;
    }
    res.status(500).json({ error: 'Failed to create folder' });
  }
};

// Update folder
export const updateFolder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { departmentId, name, description, color, isArchived } = req.body;

    const folder = await prisma.documentFolder.findUnique({
      where: { id },
    });

    if (!folder) {
      res.status(404).json({ error: 'Folder not found' });
      return;
    }

    // If name is being changed, check for duplicates
    if (name && name !== folder.name) {
      const existing = await prisma.documentFolder.findUnique({
        where: {
          projectId_name: {
            projectId: folder.projectId,
            name,
          },
        },
      });

      if (existing) {
        res.status(400).json({ error: 'Folder with this name already exists in this project' });
        return;
      }
    }

    const updated = await prisma.documentFolder.update({
      where: { id },
      data: {
        departmentId: departmentId !== undefined ? departmentId : undefined,
        name: name || undefined,
        description: description !== undefined ? description : undefined,
        color: color !== undefined ? color : undefined,
        isArchived: isArchived !== undefined ? isArchived : undefined,
      },
      include: {
        department: {
          select: {
            id: true,
            name: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    res.json(updated);
  } catch (error: any) {
    console.error('Update folder error:', error);
    if (error.code === 'P2002') {
      res.status(400).json({ error: 'Folder with this name already exists in this project' });
      return;
    }
    res.status(500).json({ error: 'Failed to update folder' });
  }
};

// Delete folder (soft delete by archiving)
export const deleteFolder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const folder = await prisma.documentFolder.findUnique({
      where: { id },
      include: {
        _count: {
          select: {
            documents: true,
          },
        },
      },
    });

    if (!folder) {
      res.status(404).json({ error: 'Folder not found' });
      return;
    }

    if (folder._count.documents > 0) {
      res.status(400).json({ error: 'Cannot delete folder with documents. Archive it instead.' });
      return;
    }

    await prisma.documentFolder.delete({
      where: { id },
    });

    res.json({ message: 'Folder deleted successfully' });
  } catch (error: any) {
    console.error('Delete folder error:', error);
    res.status(500).json({ error: 'Failed to delete folder' });
  }
};

