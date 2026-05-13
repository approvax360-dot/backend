import { Request, Response } from 'express';
import prisma from '../database';
import { signAuthToken, verifyAuthToken } from '../utils/jwt';
import { parseOrgSessionPolicies } from '../utils/orgSessionSettings';
import { hashPassword, verifyPassword } from '../utils/password';
import type { AuthRequest } from '../middleware/auth';
import {
  isOpenPublicRegistrationEnabled,
  sendPublicRegistrationDisabled,
} from '../utils/publicRegistration';

// ---------------------------------------------------------------------------
// Token helpers
// ---------------------------------------------------------------------------
//
// These wrap the JWT utilities so callers in other controllers don't have to
// know the underlying token format. They also keep the historical export
// names (`generateSimpleToken` / `verifySimpleToken`) working for any
// imports we haven't migrated yet — both now back onto signed JWTs.
// ---------------------------------------------------------------------------

const issueToken = async (userId: string): Promise<string> => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      role: true,
      organizationId: true,
      tokenVersion: true,
      organization: { select: { settings: true } },
    },
  });
  if (!user) {
    throw new Error('Cannot issue token for unknown user');
  }

  const policies = parseOrgSessionPolicies(user.organization?.settings ?? null);
  const expiresInSeconds =
    policies.absoluteMaxMinutes != null
      ? policies.absoluteMaxMinutes * 60
      : undefined;

  const token = signAuthToken(
    {
      userId: user.id,
      role: user.role,
      organizationId: user.organizationId || undefined,
      tv: user.tokenVersion,
    },
    expiresInSeconds != null ? { expiresIn: expiresInSeconds } : undefined
  );

  await prisma.user.update({
    where: { id: userId },
    data: { lastActivityAt: new Date() },
  });

  return token;
};

export const generateSimpleToken = (_userId: string): string => {
  return signAuthToken({ userId: _userId, role: 'unknown', tv: 0 });
};

export const verifySimpleToken = (token: string): string | null => {
  const payload = verifyAuthToken(token);
  return payload?.userId ?? null;
};

// ---------------------------------------------------------------------------
// Signup
// ---------------------------------------------------------------------------
export const signup = async (req: Request, res: Response): Promise<void> => {
  try {
    if (!isOpenPublicRegistrationEnabled()) {
      sendPublicRegistrationDisabled(res);
      return;
    }

    const { name, email, password, role, departmentId, organizationId } = req.body;

    if (!name || !email || !password) {
      res.status(400).json({ error: 'Name, email, and password are required' });
      return;
    }

    if (typeof password !== 'string' || password.length < 8) {
      res.status(400).json({ error: 'Password must be at least 8 characters long' });
      return;
    }

    const existingUser = await prisma.user.findUnique({ where: { email } });
    if (existingUser) {
      res.status(400).json({ error: 'User already exists' });
      return;
    }

    if (!organizationId) {
      res.status(400).json({
        error: 'Organization ID is required',
        message: 'Please sign up through organization signup or provide an organization ID',
      });
      return;
    }

    const organization = await prisma.organization.findUnique({
      where: { id: organizationId },
    });

    if (!organization) {
      res.status(400).json({ error: 'Invalid organization' });
      return;
    }

    if (organization.status !== 'active') {
      res.status(403).json({ error: 'Organization is not active' });
      return;
    }

    const { checkUserLimit } = await import('../services/userLimitService');
    const limitCheck = await checkUserLimit(organizationId);
    if (!limitCheck.canAdd) {
      res.status(403).json({
        error: 'User limit reached',
        message: limitCheck.message,
      });
      return;
    }

    const passwordHash = await hashPassword(password);

    const user = await prisma.user.create({
      data: {
        name,
        email,
        password: passwordHash,
        role: role || 'assignee',
        departmentId,
        organizationId,
        active: true,
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        departmentId: true,
        organizationId: true,
        active: true,
      },
    });

    const token = await issueToken(user.id);
    res.status(201).json({ user, token });
  } catch (error: any) {
    console.error('Signup error:', error);
    res.status(500).json({ error: 'Failed to create user' });
  }
};

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------
export const login = async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required' });
      return;
    }

    const user = await prisma.user.findFirst({
      where: {
        email: { equals: email, mode: 'insensitive' },
      },
      include: {
        organization: {
          select: { id: true, name: true, status: true, plan: true },
        },
      },
    });

    // Use a uniform error for any failure so we don't reveal whether the
    // email exists. We also avoid logging the email itself.
    const invalidCredentials = () => {
      res.status(401).json({ error: 'Invalid credentials' });
    };

    if (!user || !user.active) {
      invalidCredentials();
      return;
    }

    if (user.organizationId && user.organization) {
      if (user.organization.status === 'suspended') {
        res.status(403).json({
          error: 'Organization account is suspended',
          reason: 'Please contact support to reactivate your account',
        });
        return;
      }
      if (user.organization.status === 'cancelled') {
        res.status(403).json({
          error: 'Organization account has been cancelled',
          reason: 'Please contact support to restore your account',
        });
        return;
      }
    }

    const { ok, needsRehash } = await verifyPassword(password, user.password);
    if (!ok) {
      invalidCredentials();
      return;
    }

    // Lazy migration: legacy plaintext passwords get upgraded to bcrypt
    // on the first successful login post-deploy. Failures here must not
    // block the user from logging in.
    if (needsRehash) {
      try {
        const newHash = await hashPassword(password);
        await prisma.user.update({
          where: { id: user.id },
          data: { password: newHash },
        });
      } catch (rehashErr) {
        console.warn('Failed to rehash legacy password for user', user.id, rehashErr);
      }
    }

    const token = await issueToken(user.id);

    res.json({
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        departmentId: user.departmentId,
        organizationId: user.organizationId || undefined,
        isSuperAdmin: user.isSuperAdmin || false,
        active: user.active,
        organization: user.organization
          ? {
              id: user.organization.id,
              name: user.organization.name,
              status: user.organization.status,
              plan: user.organization.plan,
            }
          : undefined,
      },
      token,
    });
  } catch (error: any) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Failed to login' });
  }
};

// ---------------------------------------------------------------------------
// Verify token (used by the frontend session bootstrapper)
// ---------------------------------------------------------------------------
export const verifyToken = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        departmentId: true,
        organizationId: true,
        isSuperAdmin: true,
        active: true,
      },
    });

    if (!user || !user.active) {
      res.status(401).json({ error: 'User not found or inactive' });
      return;
    }

    res.json({
      valid: true,
      user: {
        ...user,
        organizationId: user.organizationId || undefined,
        isSuperAdmin: user.isSuperAdmin || false,
      },
    });
  } catch (error: any) {
    console.error('Token verification error:', error);
    res.status(500).json({ error: 'Failed to verify token' });
  }
};

// ---------------------------------------------------------------------------
// Reset password (admin-initiated, scoped to the admin's own organization)
// ---------------------------------------------------------------------------
//
// This endpoint is now authenticated. The caller must be an admin (or a
// super admin) and the target user must belong to the same organization.
// The previous behaviour — anyone on the internet resetting any password
// by simply omitting `adminPassword` — has been removed.
// ---------------------------------------------------------------------------
export const resetPassword = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { email, newPassword } = req.body;

    if (!email || !newPassword) {
      res.status(400).json({ error: 'Email and new password are required' });
      return;
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      res.status(400).json({ error: 'New password must be at least 8 characters long' });
      return;
    }

    const actor = req.user;
    if (!actor) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const isAdmin = actor.role === 'admin' || actor.isSuperAdmin === true;
    if (!isAdmin) {
      res.status(403).json({ error: 'Admin access required to reset another user\'s password' });
      return;
    }

    const target = await prisma.user.findUnique({
      where: { email },
      select: { id: true, organizationId: true },
    });
    if (!target) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // Org isolation: a regular admin can only reset users in their own org.
    // Super admins are exempt — they intentionally manage every tenant.
    if (!actor.isSuperAdmin) {
      if (!actor.organizationId || target.organizationId !== actor.organizationId) {
        res.status(403).json({ error: 'Cannot reset users in another organization' });
        return;
      }
    }

    const passwordHash = await hashPassword(newPassword);
    await prisma.user.update({
      where: { id: target.id },
      data: {
        password: passwordHash,
        tokenVersion: { increment: 1 },
      },
    });

    res.json({ message: 'Password reset successfully' });
  } catch (error: any) {
    console.error('Password reset error:', error);
    res.status(500).json({ error: 'Failed to reset password' });
  }
};

// ---------------------------------------------------------------------------
// Change own password
// ---------------------------------------------------------------------------
export const changePassword = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { currentPassword, newPassword } = req.body;
    const userId = req.user?.userId;

    if (!userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (!currentPassword || !newPassword) {
      res.status(400).json({ error: 'Current password and new password are required' });
      return;
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      res.status(400).json({ error: 'New password must be at least 8 characters long' });
      return;
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const { ok } = await verifyPassword(currentPassword, user.password);
    if (!ok) {
      res.status(401).json({ error: 'Current password is incorrect' });
      return;
    }

    const newHash = await hashPassword(newPassword);
    await prisma.user.update({
      where: { id: userId },
      data: {
        password: newHash,
        tokenVersion: { increment: 1 },
      },
    });

    const token = await issueToken(userId);
    const fresh = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        departmentId: true,
        organizationId: true,
        isSuperAdmin: true,
        active: true,
        organization: {
          select: { id: true, name: true, status: true, plan: true },
        },
      },
    });

    res.json({
      message: 'Password changed successfully',
      token,
      user: fresh
        ? {
            id: fresh.id,
            name: fresh.name,
            email: fresh.email,
            role: fresh.role,
            departmentId: fresh.departmentId,
            organizationId: fresh.organizationId || undefined,
            isSuperAdmin: fresh.isSuperAdmin || false,
            active: fresh.active,
            organization: fresh.organization
              ? {
                  id: fresh.organization.id,
                  name: fresh.organization.name,
                  status: fresh.organization.status,
                  plan: fresh.organization.plan,
                }
              : undefined,
          }
        : undefined,
    });
  } catch (error: any) {
    console.error('Change password error:', error);
    res.status(500).json({ error: 'Failed to change password' });
  }
};
