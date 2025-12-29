import { Response } from 'express';
import { AuthRequest } from './auth';

/**
 * Middleware to require executive view access
 * Allows: admin, director, cfo, hod
 */
export const requireExecutiveView = (
  req: AuthRequest,
  res: Response,
  next: Function
): void => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const executiveRoles = ['admin', 'director', 'cfo', 'hod'];
  
  if (!executiveRoles.includes(req.user.role)) {
    res.status(403).json({ 
      error: 'Executive access required',
      required: executiveRoles,
      current: req.user.role,
    });
    return;
  }

  next();
};














