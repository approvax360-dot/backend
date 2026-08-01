import { Response, NextFunction } from 'express';
import { AuthRequest } from './auth';
import prisma from '../database';
import { ensureOrganizationFeatures } from '../utils/organizationFeatures';

export const requireFeature = (featureKey: string) => {
  return async (
    req: AuthRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const organizationId = req.user?.organizationId;
      const userId = req.user?.userId;
      const email = req.user?.email;

      console.log('[Feature Check]', {
        featureKey,
        organizationId,
        userId,
        email,
        isSuperAdmin: req.user?.isSuperAdmin,
      });

      if (!organizationId) {
        console.log('[Feature Check] FAILED: No organizationId for user', { userId, email });
        res.status(403).json({ 
          error: 'Organization access required',
          debug: { userId, email, hasOrganizationId: false }
        });
        return;
      }

      // Super admins bypass feature checks
      if (req.user?.isSuperAdmin) {
        console.log('[Feature Check] BYPASSED: Super admin access');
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

      console.log('[Feature Check] Database query result:', {
        featureKey,
        organizationId,
        featureFound: !!feature,
        featureEnabled: feature?.enabled,
        featureData: feature ? { id: feature.id, enabled: feature.enabled } : null,
      });

      if (!feature) {
        // Self-heal orgs created without feature rows
        await ensureOrganizationFeatures(organizationId);
        const healed = await prisma.organizationFeature.findUnique({
          where: {
            organizationId_featureKey: {
              organizationId,
              featureKey,
            },
          },
        });
        if (healed?.enabled) {
          return next();
        }

        // Check if any features exist for this organization
        const orgFeatures = await prisma.organizationFeature.findMany({
          where: { organizationId },
          select: { featureKey: true, enabled: true },
        });
        console.log('[Feature Check] All features for organization:', orgFeatures);
        
        res.status(403).json({
          error: 'Feature not available',
          message: `This feature is not available on your current plan. Please upgrade to access ${featureKey}.`,
          featureKey,
          organizationId,
          upgradeRequired: true,
          debug: {
            featureExists: false,
            availableFeatures: orgFeatures,
          },
        });
        return;
      }

      if (!feature.enabled) {
        console.log('[Feature Check] FAILED: Feature exists but is disabled', {
          featureKey,
          organizationId,
          featureId: feature.id,
        });
        res.status(403).json({
          error: 'Feature not available',
          message: `This feature is not available on your current plan. Please upgrade to access ${featureKey}.`,
          featureKey,
          organizationId,
          upgradeRequired: true,
          debug: {
            featureExists: true,
            featureEnabled: false,
          },
        });
        return;
      }

      console.log('[Feature Check] SUCCESS: Feature access granted', {
        featureKey,
        organizationId,
      });
      next();
    } catch (error: any) {
      console.error('[Feature Check] ERROR:', {
        error: error.message,
        stack: error.stack,
        featureKey,
        organizationId: req.user?.organizationId,
      });
      res.status(500).json({ error: 'Failed to check feature access' });
    }
  };
};

