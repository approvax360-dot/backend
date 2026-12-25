import { Response } from 'express';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';
import { buildOrganizationFilter, getUserOrganizationId, verifyOrganizationAccess } from '../utils/organizationFilter';
import {
  buildCacheKey,
  fingerprintQuery,
  invalidateLookupProjectsForOrg,
  moduleReadCache,
  TAB_NS,
} from '../information/cache/tabCache';

export const createProject = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { name, description, color } = req.body;
    const orgId = getUserOrganizationId(req);

    if (!name) {
      res.status(400).json({ error: 'Project name is required' });
      return;
    }

    if (!orgId && !req.user?.isSuperAdmin) {
      res.status(403).json({ error: 'Organization required to create project' });
      return;
    }

    const project = await prisma.project.create({
      data: {
        name,
        description: description || null,
        color: color || '#6366f1',
        createdById: req.user!.userId,
        organizationId: orgId || undefined,
      },
      select: {
        id: true,
        name: true,
        description: true,
        color: true,
        isArchived: true,
        pcsEnabled: true,
        createdById: true,
        organizationId: true,
        createdAt: true,
        updatedAt: true,
        createdBy: { select: { id: true, name: true, email: true } },
      },
    });

    invalidateLookupProjectsForOrg(project.organizationId ?? orgId);
    res.status(201).json(project);
  } catch (error: any) {
    console.error('Create project error:', error);
    res.status(500).json({ error: 'Failed to create project' });
  }
};

export const getProjects = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const includeArchived = req.query.includeArchived === 'true';
    const orgFilter = buildOrganizationFilter(req);

    // Indexed filter: organizationId + isArchived
    const where: Record<string, unknown> = {
      ...orgFilter,
    };
    if (!includeArchived) {
      where.isArchived = false;
    }

    const orgId =
      (orgFilter as { organizationId?: string }).organizationId ??
      req.user?.organizationId ??
      null;
    const cacheKey = buildCacheKey(
      TAB_NS.lookupProjects,
      orgId,
      fingerprintQuery([includeArchived]),
    );

    const projects = await moduleReadCache.getOrLoad(
      cacheKey,
      async () => {
        const rows = await prisma.project.findMany({
          where,
          select: {
            id: true,
            name: true,
            description: true,
            color: true,
            isArchived: true,
            pcsEnabled: true,
            createdById: true,
            organizationId: true,
            createdAt: true,
            updatedAt: true,
            createdBy: { select: { id: true, name: true, email: true } },
          },
          orderBy: { createdAt: 'desc' },
        });
        // Relation `_count` scans tasks / folders per project; indexed groupBys do not.
        const ids = rows.map((p) => p.id);
        const [taskCounts, folderCounts] = ids.length
          ? await Promise.all([
              prisma.task.groupBy({ by: ['projectId'], where: { projectId: { in: ids } }, _count: { _all: true } }),
              prisma.taskFolder.groupBy({ by: ['projectId'], where: { projectId: { in: ids } }, _count: { _all: true } }),
            ])
          : [[], []];
        const tasksBy = new Map(taskCounts.map((c) => [c.projectId, c._count._all]));
        const foldersBy = new Map(folderCounts.map((c) => [c.projectId, c._count._all]));
        return rows.map((p) => ({
          ...p,
          _count: { tasks: tasksBy.get(p.id) ?? 0, folders: foldersBy.get(p.id) ?? 0 },
        }));
      },
      { route: 'GET /projects', orgId },
    );

    res.json(projects);
  } catch (error: any) {
    console.error('Get projects error:', error);
    res.status(500).json({ error: 'Failed to fetch projects' });
  }
};

export const getProjectById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const project = await prisma.project.findUnique({
      where: { id },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        folders: {
          include: {
            _count: { select: { tasks: true } },
          },
          orderBy: { order: 'asc' },
        },
        _count: {
          select: {
            tasks: true,
            folders: true,
          },
        },
      },
    });

    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }

    // Verify organization access
    const hasAccess = await verifyOrganizationAccess(req, project.organizationId);
    if (!hasAccess) {
      res.status(403).json({ error: 'Access denied: Project belongs to a different organization' });
      return;
    }

    res.json(project);
  } catch (error: any) {
    console.error('Get project error:', error);
    res.status(500).json({ error: 'Failed to fetch project' });
  }
};

export const updateProject = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, description, color, isArchived, pcsEnabled } = req.body;

    const project = await prisma.project.findUnique({
      where: { id },
      select: { organizationId: true, createdById: true },
    });

    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }

    // Verify organization access
    const hasAccess = await verifyOrganizationAccess(req, project.organizationId);
    if (!hasAccess) {
      res.status(403).json({ error: 'Access denied: Project belongs to a different organization' });
      return;
    }

    // Only creator or admin can update
    if (project.createdById !== req.user!.userId && req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Not authorized to update this project' });
      return;
    }

    const updateData: Record<string, unknown> = {};
    if (name !== undefined) updateData.name = name;
    if (description !== undefined) updateData.description = description;
    if (color !== undefined) updateData.color = color;
    if (isArchived !== undefined) updateData.isArchived = isArchived;

    if (pcsEnabled !== undefined) {
      if (req.user!.role !== 'admin') {
        res.status(403).json({ error: 'Only organization admins can enable Project Control on a project' });
        return;
      }
      if (pcsEnabled === true && project.organizationId) {
        const pcsFeature = await prisma.organizationFeature.findUnique({
          where: {
            organizationId_featureKey: {
              organizationId: project.organizationId,
              featureKey: 'project_control',
            },
          },
        });
        if (!pcsFeature?.enabled) {
          res.status(403).json({
            error: 'Project Control is not enabled for this organization. Contact your platform administrator.',
          });
          return;
        }
      }
      updateData.pcsEnabled = Boolean(pcsEnabled);
    }

    const updated = await prisma.project.update({
      where: { id },
      data: updateData,
      select: {
        id: true,
        name: true,
        description: true,
        color: true,
        isArchived: true,
        pcsEnabled: true,
        createdById: true,
        organizationId: true,
        createdAt: true,
        updatedAt: true,
        createdBy: { select: { id: true, name: true, email: true } },
      },
    });

    invalidateLookupProjectsForOrg(project.organizationId);
    res.json(updated);
  } catch (error: any) {
    console.error('Update project error:', error);
    res.status(500).json({ error: 'Failed to update project' });
  }
};

export const deleteProject = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const project = await prisma.project.findUnique({
      where: { id },
      select: { organizationId: true, createdById: true },
    });

    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }

    // Verify organization access
    const hasAccess = await verifyOrganizationAccess(req, project.organizationId);
    if (!hasAccess) {
      res.status(403).json({ error: 'Access denied: Project belongs to a different organization' });
      return;
    }

    // Only creator or admin can delete
    if (project.createdById !== req.user!.userId && req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Not authorized to delete this project' });
      return;
    }

    await prisma.project.delete({
      where: { id },
    });

    invalidateLookupProjectsForOrg(project.organizationId);
    res.json({ message: 'Project deleted successfully' });
  } catch (error: any) {
    console.error('Delete project error:', error);
    res.status(500).json({ error: 'Failed to delete project' });
  }
};

export const archiveProject = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { archive } = req.body; // true to archive, false to unarchive

    const project = await prisma.project.findUnique({
      where: { id },
      select: { organizationId: true, createdById: true },
    });

    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }

    // Verify organization access
    const hasAccess = await verifyOrganizationAccess(req, project.organizationId);
    if (!hasAccess) {
      res.status(403).json({ error: 'Access denied: Project belongs to a different organization' });
      return;
    }

    // Only creator or admin can archive
    if (project.createdById !== req.user!.userId && req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Not authorized to archive this project' });
      return;
    }

    const updated = await prisma.project.update({
      where: { id },
      data: { isArchived: archive !== false }, // Default to true if not specified
      select: {
        id: true,
        name: true,
        description: true,
        color: true,
        isArchived: true,
        pcsEnabled: true,
        createdById: true,
        organizationId: true,
        createdAt: true,
        updatedAt: true,
        createdBy: { select: { id: true, name: true, email: true } },
      },
    });

    invalidateLookupProjectsForOrg(project.organizationId);
    res.json(updated);
  } catch (error: any) {
    console.error('Archive project error:', error);
    res.status(500).json({ error: 'Failed to archive project' });
  }
};

export const duplicateProject = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { name } = req.body; // Optional new name

    const project = await prisma.project.findUnique({
      where: { id },
      include: {
        folders: {
          include: {
            _count: { select: { tasks: true } },
          },
        },
      },
    });

    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }

    // Verify organization access
    const hasAccess = await verifyOrganizationAccess(req, project.organizationId);
    if (!hasAccess) {
      res.status(403).json({ error: 'Access denied: Project belongs to a different organization' });
      return;
    }

    // Only creator or admin can duplicate
    if (project.createdById !== req.user!.userId && req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Not authorized to duplicate this project' });
      return;
    }

    // Create new project with same organization
    const newProject = await prisma.project.create({
      data: {
        name: name || `${project.name} (Copy)`,
        description: project.description,
        color: project.color,
        createdById: req.user!.userId,
        organizationId: project.organizationId || undefined,
        isArchived: false,
      },
    });

    // Duplicate folders
    if (project.folders.length > 0) {
      await Promise.all(
        project.folders.map((folder) =>
          prisma.taskFolder.create({
            data: {
              projectId: newProject.id,
              name: folder.name,
              description: folder.description,
              color: folder.color,
              order: folder.order,
              createdById: req.user!.userId,
            },
          })
        )
      );
    }

    // Fetch the created project with folders
    const createdProject = await prisma.project.findUnique({
      where: { id: newProject.id },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        folders: true,
        _count: {
          select: {
            tasks: true,
            folders: true,
          },
        },
      },
    });

    invalidateLookupProjectsForOrg(project.organizationId);
    res.status(201).json(createdProject);
  } catch (error: any) {
    console.error('Duplicate project error:', error);
    res.status(500).json({ error: 'Failed to duplicate project' });
  }
};

