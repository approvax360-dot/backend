import { Response, NextFunction } from 'express';
import { AuthRequest } from './auth';
import { buildAuthorizedContext, isAuthPipelineEnabled } from './authorizedContext';

export type AuthRequestWithContext = AuthRequest & {
  authorizedContext?: ReturnType<typeof buildAuthorizedContext>;
};

/**
 * Gate 1 — Tenant assertion (Directive 7).
 * Requires organizationId unless super-admin. Roll back with USE_AUTH_PIPELINE=false.
 */
export const assertTenant = (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): void => {
  if (!isAuthPipelineEnabled()) {
    next();
    return;
  }

  if (req.user?.isSuperAdmin) {
    next();
    return;
  }

  if (!req.user?.organizationId) {
    res.status(403).json({ error: 'Organization access required' });
    return;
  }

  next();
};

export const attachAuthorizedContext = (
  req: AuthRequest,
  _res: Response,
  next: NextFunction,
): void => {
  if (req.user) {
    (req as AuthRequestWithContext).authorizedContext = buildAuthorizedContext(req);
  }
  next();
};

/** Gate 1 — reuse on approval mutation routes (G1.6/G1.7). */
export const tenantPipeline = [attachAuthorizedContext, assertTenant];
