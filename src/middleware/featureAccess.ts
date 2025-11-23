import { Response, NextFunction } from 'express';
import { AuthRequest } from './auth';
import prisma from '../database';

export const requireFeature = (featureKey: string) => {
  return async (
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

      // Super admins bypass feature checks
      if (req.user?.isSuperAdmin) {
        return next();
      }

      const feature = await prisma.organizationFeature.findUnique({
        where: {
          organizationId_featureKey: {
            organizationId,
            featureKey,
          },
        },
      });

      if (!feature || !feature.enabled) {
        res.status(403).json({
          error: 'Feature not available',
          message: `This feature is not available on your current plan. Please upgrade to access ${featureKey}.`,
          featureKey,
          upgradeRequired: true,
        });
        return;
      }

      next();
    } catch (error: any) {
      console.error('Feature check error:', error);
      res.status(500).json({ error: 'Failed to check feature access' });
    }
  };
};

