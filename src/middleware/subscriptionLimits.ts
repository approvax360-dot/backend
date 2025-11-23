import { Response, NextFunction } from 'express';
import { AuthRequest } from './auth';
import { checkUserLimit } from '../services/userLimitService';
import prisma from '../database';

// Check if organization can add more users
export const enforceUserLimit = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      res.status(403).json({ error: 'Organization access required' });
      return;
    }

    // Super admins bypass limits
    if (req.user?.isSuperAdmin) {
      return next();
    }

    const limitCheck = await checkUserLimit(organizationId);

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

    next();
  } catch (error: any) {
    console.error('Limit check error:', error);
    res.status(500).json({ error: 'Failed to check limits' });
  }
};

// Check if organization can add more projects
export const enforceProjectLimit = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      res.status(403).json({ error: 'Organization access required' });
      return;
    }

    if (req.user?.isSuperAdmin) {
      return next();
    }

    const organization = await prisma.organization.findUnique({
      where: { id: organizationId },
    });

    if (!organization) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    const currentProjects = await prisma.project.count({
      where: {
        organizationId,
        isArchived: false,
      },
    });

    const maxProjects = organization.maxProjects === -1 ? Infinity : organization.maxProjects;

    if (currentProjects >= maxProjects) {
      res.status(403).json({
        error: 'Project limit reached',
        message: `You have reached your plan limit of ${maxProjects} projects. Please upgrade to add more.`,
        currentCount: currentProjects,
        maxProjects: organization.maxProjects,
        upgradeRequired: true,
      });
      return;
    }

    next();
  } catch (error: any) {
    console.error('Project limit check error:', error);
    res.status(500).json({ error: 'Failed to check limits' });
  }
};

