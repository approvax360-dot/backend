import { Request, Response, NextFunction } from 'express';
import prisma from '../database';
import { verifyAuthToken } from '../utils/jwt';
import { parseOrgSessionPolicies } from '../utils/orgSessionSettings';
import { checkLoadTestWrite, isLoadTestEmail } from '../services/loadTestUsers';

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
  /** Set for load-test accounts when the target is verified as their own "[load-test]" task. */
  loadTestOwnTask?: boolean;
}

const ACTIVITY_BUMP_MS = 90_000;
let lastBumpErrorLogAt = 0;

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
        help: 'Get your token by logging in at POST /api/auth/login',
      });
      return;
    }

    const token = authHeader.substring(7);
    const jwtPayload = verifyAuthToken(token);

    if (!jwtPayload) {
      res.status(401).json({ error: 'Invalid token' });
      return;
    }

    const jwtTv = jwtPayload.tv ?? 0;

    const user = await prisma.user.findUnique({
      where: { id: jwtPayload.userId },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        organizationId: true,
        isSuperAdmin: true,
        active: true,
        tokenVersion: true,
        lastActivityAt: true,
        organization: { select: { settings: true } },
      },
    });

    if (!user || !user.active) {
      res.status(401).json({ error: 'User not found or inactive' });
      return;
    }

    if ((user.tokenVersion ?? 0) !== jwtTv) {
      res.status(401).json({
        error: 'Session ended. Please sign in again.',
        code: 'SESSION_INVALIDATED',
      });
      return;
    }

    const policies = parseOrgSessionPolicies(user.organization?.settings ?? null);
    if (policies.idleTimeoutMinutes != null && user.lastActivityAt) {
      const elapsed = Date.now() - user.lastActivityAt.getTime();
      if (elapsed > policies.idleTimeoutMinutes * 60 * 1000) {
        res.status(401).json({
          error: 'You were signed out after a period of inactivity.',
          code: 'SESSION_IDLE_TIMEOUT',
        });
        return;
      }
    }

    const shouldBump =
      !user.lastActivityAt ||
      Date.now() - user.lastActivityAt.getTime() > ACTIVITY_BUMP_MS;
    if (shouldBump) {
      void prisma.user
        .update({
          where: { id: user.id },
          data: { lastActivityAt: new Date() },
        })
        .catch((err: any) => {
          // A silently failing bump makes idle-timeout sign everyone out (e.g. Mongo without a replica set).
          const now = Date.now();
          if (now - lastBumpErrorLogAt > 60_000) {
            lastBumpErrorLogAt = now;
            console.error('[auth] lastActivityAt update failed — sessions will hit idle timeout:', err?.message || err);
          }
        });
    }

    req.user = {
      userId: user.id,
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      organizationId: user.organizationId || undefined,
      isSuperAdmin: user.isSuperAdmin || false,
    };

    if (user.organizationId) {
      req.organizationId = user.organizationId;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && isLoadTestEmail(user.email)) {
      const check = await checkLoadTestWrite(req.method, req.originalUrl, user.id, req.body);
      if (check.reason) {
        res.status(403).json({ error: check.reason, code: 'LOADTEST_SANDBOX' });
        return;
      }
      req.loadTestOwnTask = check.ownTestTask;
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
