import { Response, NextFunction } from 'express';
import { AuthRequest } from '../../middleware/auth';

/**
 * Phase 1A skeleton — blocks external portal JWT sessions from internal PCS APIs.
 * External auth ships in Phase 1B with separate route group (/portal).
 */
export const requireInternalUser = (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): void => {
  const userType = (req as AuthRequest & { userType?: string }).userType;
  if (userType === 'external') {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (!req.user?.userId) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  next();
};
