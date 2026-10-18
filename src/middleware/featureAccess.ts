import { Response, NextFunction } from 'express';
import { AuthRequest } from './auth';
import prisma from '../database';
import { ensureOrganizationFeatures } from '../utils/organizationFeatures';
import { cache, buildCacheKey } from '../utils/cacheProvider';

/**
 * Feature gating runs on hot, polled endpoints (approval bucket, task routes),
 * so the per-org/feature result is cached briefly instead of hitting MongoDB
 * on every request. Only the boolean "enabled" outcome is cached; the 403
 * response bodies below are still built from fresh data on a cache miss.
 */
const FEATURE_CACHE_NS = 'org-feature';
const FEATURE_CACHE_TTL_MS = 30 * 1000;

const featureCacheKey = (organizationId: string, featureKey: string) =>
  buildCacheKey(FEATURE_CACHE_NS, organizationId, featureKey);

/** Call after any write to OrganizationFeature so changes apply immediately. */
export const invalidateOrganizationFeatureCache = (organizationId: string): void => {
  cache.deleteByPrefix(buildCacheKey(FEATURE_CACHE_NS, organizationId));
};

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

      const cacheKey = featureCacheKey(organizationId, featureKey);
      if (cache.get<boolean>(cacheKey) === true) {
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
          cache.set(cacheKey, true, FEATURE_CACHE_TTL_MS);
          return next();
        }

        const orgFeatures = await prisma.organizationFeature.findMany({
          where: { organizationId },
          select: { featureKey: true, enabled: true },
        });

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

      cache.set(cacheKey, true, FEATURE_CACHE_TTL_MS);
      next();
    } catch (error: any) {
      console.error('[Feature Check] ERROR:', {
        error: error.message,
        featureKey,
        organizationId: req.user?.organizationId,
      });
      res.status(500).json({ error: 'Failed to check feature access' });
    }
  };
};
