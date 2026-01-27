import { Request, Response, NextFunction } from 'express';
import { verifySimpleToken } from '../controllers/authController';
import prisma from '../database';

export interface AuthRequest extends Request {
  user?: {
    userId: string;
    id: string; // alias for userId
    name: string;
    email: string;
    role: string;
    organizationId?: string;
    isSuperAdmin?: boolean;
  };
  organizationId?: string; // For request scoping
}

export const authenticate = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ 
        error: 'No token provided',
        message: 'This endpoint requires authentication. Please include a Bearer token in the Authorization header.',
        hint: 'Format: Authorization: Bearer <your-token>',
        help: 'Get your token by logging in at POST /api/auth/login'
      });
      return;
    }

    const token = authHeader.substring(7);
    const userId = verifySimpleToken(token);

    if (!userId) {
      res.status(401).json({ error: 'Invalid token' });
      return;
    }

    // Verify user still exists and is active
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        organizationId: true,
        isSuperAdmin: true,
        active: true,
      },
    });

    if (!user || !user.active) {
      res.status(401).json({ error: 'User not found or inactive' });
      return;
    }

    req.user = {
      userId: user.id,
      id: user.id, // alias for userId
      name: user.name,
      email: user.email,
      role: user.role,
      organizationId: user.organizationId || undefined,
      isSuperAdmin: user.isSuperAdmin || false,
    };

    // Set organizationId on request for easy access
    if (user.organizationId) {
      req.organizationId = user.organizationId;
    }

    next();
  } catch (error) {
    res.status(401).json({ error: 'Invalid token' });
  }
};

// Alias for authenticate
export const authenticateToken = authenticate;

export const requireRole = (roles: string[]) => {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const roleArray = Array.isArray(roles) ? roles : [roles];
    if (!roleArray.includes(req.user.role)) {
      res.status(403).json({ 
        error: 'Insufficient permissions',
        required: roleArray,
        current: req.user.role,
      });
      return;
    }

    next();
  };
};

// Alias for requireRole (for backward compatibility)
export const authorize = requireRole;

// Super Admin middleware
export const requireSuperAdmin = (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): void => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  if (!req.user.isSuperAdmin) {
    res.status(403).json({ error: 'Super admin access required' });
    return;
  }

  next();
};

// Organization scoping middleware
export const scopeToOrganization = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  // Super admins can access all organizations
  if (req.user?.isSuperAdmin) {
    return next();
  }

  // Regular users are scoped to their organization
  if (req.user?.organizationId) {
    req.organizationId = req.user.organizationId;
  } else {
    res.status(403).json({ error: 'Organization access required' });
    return;
  }

  next();
};
