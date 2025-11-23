import { Response } from 'express';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';

export const createTaskFolder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { projectId, name, description, color, order } = req.body;

    if (!projectId || !name) {
      res.status(400).json({ error: 'Project ID and folder name are required' });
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

    const folder = await prisma.taskFolder.create({
      data: {
        projectId,
        name,
        description: description || null,
        color: color || null,
        order: order || 0,
        createdById: req.user!.userId,
      },
      include: {
        project: true,
        createdBy: { select: { id: true, name: true, email: true } },
      },
    });

    res.status(201).json(folder);
  } catch (error: any) {
    if (error.code === 'P2002') {
      res.status(400).json({ error: 'Folder with this name already exists in this project' });
      return;
    }
    console.error('Create folder error:', error);
    res.status(500).json({ error: 'Failed to create folder' });
  }
};

export const getTaskFolders = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { projectId, includeArchived } = req.query;

    const where: any = {};
    if (projectId) {
      where.projectId = projectId as string;
    }
    if (includeArchived !== 'true') {
      where.isArchived = false;
    }

    const folders = await prisma.taskFolder.findMany({
      where,
      include: {
        project: true,
        createdBy: { select: { id: true, name: true, email: true } },
        _count: {
          select: {
            tasks: true,
          },
        },
      },
      orderBy: { order: 'asc' },
    });

    res.json(folders);
  } catch (error: any) {
    console.error('Get folders error:', error);
    res.status(500).json({ error: 'Failed to fetch folders' });
  }
};

export const getTaskFolderById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const folder = await prisma.taskFolder.findUnique({
      where: { id },
      include: {
        project: true,
        createdBy: { select: { id: true, name: true, email: true } },
        _count: {
          select: {
            tasks: true,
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

export const updateTaskFolder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, description, color, order, isArchived } = req.body;

    const folder = await prisma.taskFolder.findUnique({
      where: { id },
    });

    if (!folder) {
      res.status(404).json({ error: 'Folder not found' });
      return;
    }

    // Only creator or admin can update
    if (folder.createdById !== req.user!.userId && req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Not authorized to update this folder' });
      return;
    }

    const updateData: any = {};
    if (name !== undefined) updateData.name = name;
    if (description !== undefined) updateData.description = description;
    if (color !== undefined) updateData.color = color;
    if (order !== undefined) updateData.order = order;
    if (isArchived !== undefined) updateData.isArchived = isArchived;

    const updated = await prisma.taskFolder.update({
      where: { id },
      data: updateData,
      include: {
        project: true,
        createdBy: { select: { id: true, name: true, email: true } },
      },
    });

    res.json(updated);
  } catch (error: any) {
    if (error.code === 'P2002') {
      res.status(400).json({ error: 'Folder with this name already exists in this project' });
      return;
    }
    console.error('Update folder error:', error);
    res.status(500).json({ error: 'Failed to update folder' });
  }
};

export const deleteTaskFolder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const folder = await prisma.taskFolder.findUnique({
      where: { id },
    });

    if (!folder) {
      res.status(404).json({ error: 'Folder not found' });
      return;
    }

    // Only creator or admin can delete
    if (folder.createdById !== req.user!.userId && req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Not authorized to delete this folder' });
      return;
    }

    await prisma.taskFolder.delete({
      where: { id },
    });

    res.json({ message: 'Folder deleted successfully' });
  } catch (error: any) {
    console.error('Delete folder error:', error);
    res.status(500).json({ error: 'Failed to delete folder' });
  }
};

export const archiveTaskFolder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { archive } = req.body; // true to archive, false to unarchive

    const folder = await prisma.taskFolder.findUnique({
      where: { id },
    });

    if (!folder) {
      res.status(404).json({ error: 'Folder not found' });
      return;
    }

    // Only creator or admin can archive
    if (folder.createdById !== req.user!.userId && req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Not authorized to archive this folder' });
      return;
    }

    const updated = await prisma.taskFolder.update({
      where: { id },
      data: { isArchived: archive !== false }, // Default to true if not specified
      include: {
        project: true,
        createdBy: { select: { id: true, name: true, email: true } },
      },
    });

    res.json(updated);
  } catch (error: any) {
    console.error('Archive folder error:', error);
    res.status(500).json({ error: 'Failed to archive folder' });
  }
};

export const duplicateTaskFolder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, projectId } = req.body; // Optional new name and projectId

    const folder = await prisma.taskFolder.findUnique({
      where: { id },
      include: {
        project: true,
        _count: { select: { tasks: true } },
      },
    });

    if (!folder) {
      res.status(404).json({ error: 'Folder not found' });
      return;
    }

    // Only creator or admin can duplicate
    if (folder.createdById !== req.user!.userId && req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Not authorized to duplicate this folder' });
      return;
    }

    // Use provided projectId or keep same project
    const targetProjectId = projectId || folder.projectId;

    // Verify target project exists
    const targetProject = await prisma.project.findUnique({
      where: { id: targetProjectId },
    });

    if (!targetProject) {
      res.status(404).json({ error: 'Target project not found' });
      return;
    }

    // Create new folder
    const newFolder = await prisma.taskFolder.create({
      data: {
        projectId: targetProjectId,
        name: name || `${folder.name} (Copy)`,
        description: folder.description,
        color: folder.color,
        order: folder.order,
        createdById: req.user!.userId,
        isArchived: false,
      },
      include: {
        project: true,
        createdBy: { select: { id: true, name: true, email: true } },
        _count: {
          select: {
            tasks: true,
          },
        },
      },
    });

    res.status(201).json(newFolder);
  } catch (error: any) {
    if (error.code === 'P2002') {
      res.status(400).json({ error: 'Folder with this name already exists in the target project' });
      return;
    }
    console.error('Duplicate folder error:', error);
    res.status(500).json({ error: 'Failed to duplicate folder' });
  }
};

export const moveTaskFolder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { projectId } = req.body;

    if (!projectId) {
      res.status(400).json({ error: 'Project ID is required' });
      return;
    }

    const folder = await prisma.taskFolder.findUnique({
      where: { id },
    });

    if (!folder) {
      res.status(404).json({ error: 'Folder not found' });
      return;
    }

    // Only creator or admin can move
    if (folder.createdById !== req.user!.userId && req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Not authorized to move this folder' });
      return;
    }

    // Verify target project exists
    const targetProject = await prisma.project.findUnique({
      where: { id: projectId },
    });

    if (!targetProject) {
      res.status(404).json({ error: 'Target project not found' });
      return;
    }

    // Check if folder with same name exists in target project
    const existingFolder = await prisma.taskFolder.findUnique({
      where: {
        projectId_name: {
          projectId,
          name: folder.name,
        },
      },
    });

    if (existingFolder) {
      res.status(400).json({ error: 'A folder with this name already exists in the target project' });
      return;
    }

    // Move folder
    const moved = await prisma.taskFolder.update({
      where: { id },
      data: { projectId },
      include: {
        project: true,
        createdBy: { select: { id: true, name: true, email: true } },
        _count: {
          select: {
            tasks: true,
          },
        },
      },
    });

    res.json(moved);
  } catch (error: any) {
    if (error.code === 'P2002') {
      res.status(400).json({ error: 'A folder with this name already exists in the target project' });
      return;
    }
    console.error('Move folder error:', error);
    res.status(500).json({ error: 'Failed to move folder' });
  }
};

