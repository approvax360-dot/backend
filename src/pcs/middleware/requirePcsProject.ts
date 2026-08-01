import { Response, NextFunction } from 'express';
import { AuthRequest } from '../../middleware/auth';
import { getUserOrganizationId } from '../../utils/organizationFilter';
import { assertPcsProjectAccess, PcsTenantError } from '../utils/pcsTenant';

/**
 * Ensures the authenticated user belongs to an org and the target project
 * is tenant-scoped and PCS-enabled.
 */
export const requirePcsProject = (source: 'params' | 'body' = 'params', key = 'projectId') => {
  return async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const organizationId = getUserOrganizationId(req);
      if (!organizationId && !req.user?.isSuperAdmin) {
        res.status(403).json({ error: 'Organization access required' });
        return;
      }

      const projectId =
        source === 'params'
          ? (req.params[key] as string | undefined)
          : (req.body?.[key] as string | undefined);

      if (!projectId) {
        res.status(400).json({ error: 'projectId is required' });
        return;
      }

      if (!organizationId) {
        // Super admin without org context — load project to verify PCS
        const { default: prisma } = await import('../../database');
        const project = await prisma.project.findUnique({
          where: { id: projectId },
          select: { pcsEnabled: true },
        });
        if (!project?.pcsEnabled) {
          res.status(403).json({ error: 'PCS is not enabled for this project' });
          return;
        }
        next();
        return;
      }

      await assertPcsProjectAccess(projectId, organizationId, { requirePcsEnabled: true });
      next();
    } catch (err) {
      if (err instanceof PcsTenantError) {
        const status = err.code === 'NOT_FOUND' ? 404 : 403;
        res.status(status).json({ error: err.message });
        return;
      }
      console.error('[PCS] requirePcsProject error:', err);
      res.status(500).json({ error: 'Failed to validate PCS project access' });
    }
  };
};
