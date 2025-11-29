import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import prisma from '../database';

// Simple token generation - just base64 encode user ID
export const generateSimpleToken = (userId: string): string => {
  return Buffer.from(userId).toString('base64');
};

export const verifySimpleToken = (token: string): string | null => {
  try {
    return Buffer.from(token, 'base64').toString('utf-8');
  } catch {
    return null;
  }
};

export const signup = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, email, password, role, departmentId, organizationId } = req.body;

    if (!name || !email || !password) {
      res.status(400).json({ error: 'Name, email, and password are required' });
      return;
    }

    // Check if user already exists
    const existingUser = await prisma.user.findUnique({
      where: { email },
    });

    if (existingUser) {
      res.status(400).json({ error: 'User already exists' });
      return;
    }

    // Organization ID is now REQUIRED - no default assignment
    if (!organizationId) {
      res.status(400).json({ 
        error: 'Organization ID is required',
        message: 'Please sign up through organization signup or provide an organization ID'
      });
      return;
    }

    // Verify organization exists and is active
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

    // Check user limit
    const { checkUserLimit } = await import('../services/userLimitService');
    const limitCheck = await checkUserLimit(organizationId);
    
    if (!limitCheck.canAdd) {
      res.status(403).json({ 
        error: 'User limit reached',
        message: limitCheck.message 
      });
      return;
    }

    // Create user with organizationId
    const user = await prisma.user.create({
      data: {
        name,
        email,
        password: password, // Store as plaintext
        role: role || 'assignee',
        departmentId,
        organizationId: organizationId, // ← Required organization
        active: true,
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        departmentId: true,
        organizationId: true, // ← Include in response
        active: true,
      },
    });

    const token = generateSimpleToken(user.id);

    res.status(201).json({
      user,
      token,
    });
  } catch (error: any) {
    console.error('Signup error:', error);
    res.status(500).json({ error: 'Failed to create user' });
  }
};

export const login = async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, password } = req.body;

    // Set CORS headers before any response
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, Accept, Origin');
    } else {
      res.setHeader('Access-Control-Allow-Origin', '*');
    }

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required' });
      return;
    }

    // Case-insensitive email lookup with organization
    const user = await prisma.user.findFirst({
      where: {
        email: {
          equals: email,
          mode: 'insensitive', // Case-insensitive for MongoDB
        },
      },
      include: {
        organization: {
          select: {
            id: true,
            name: true,
            status: true,
            plan: true,
          },
        },
      },
    });

    if (!user) {
      console.log(`Login attempt failed: User not found for email: ${email}`);
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }

    if (!user.active) {
      console.log(`Login attempt failed: User ${email} is inactive`);
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }

    // Check organization status
    if (user.organizationId && user.organization) {
      if (user.organization.status === 'suspended') {
        res.status(403).json({ 
          error: 'Organization account is suspended',
          reason: 'Please contact support to reactivate your account'
        });
        return;
      }

      if (user.organization.status === 'cancelled') {
        res.status(403).json({ 
          error: 'Organization account has been cancelled',
          reason: 'Please contact support to restore your account'
        });
        return;
      }
    }

    // Password comparison with bcrypt support and backward compatibility
    let passwordValid = false;
    
    // Check if stored password is a bcrypt hash (starts with $2a$, $2b$, or $2y$)
    if (user.password.startsWith('$2')) {
      // Password is hashed, use bcrypt comparison
      passwordValid = await bcrypt.compare(password, user.password);
    } else {
      // Legacy plaintext password, compare directly (for backward compatibility during migration)
      passwordValid = user.password === password;
    }
    
    if (!passwordValid) {
      console.log(`Login attempt failed: Password mismatch for ${email}`);
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }

    console.log(`Login successful for user: ${user.email}`);

    const token = generateSimpleToken(user.id);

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
        organization: user.organization ? {
          id: user.organization.id,
          name: user.organization.name,
          status: user.organization.status,
          plan: user.organization.plan,
        } : undefined,
      },
      token,
    });
  } catch (error: any) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Failed to login' });
  }
};

// Verify token endpoint - check if token is still valid
export const verifyToken = async (req: any, res: Response): Promise<void> => {
  try {
    // If we reach here, token is valid (authenticate middleware passed)
    const user = await prisma.user.findUnique({
      where: { id: req.user.userId },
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

// Reset password (admin only or by email)
export const resetPassword = async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, newPassword, adminPassword } = req.body;

    if (!email || !newPassword) {
      res.status(400).json({ error: 'Email and new password are required' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { email },
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // If adminPassword is provided, verify it's an admin
    if (adminPassword) {
      const admin = await prisma.user.findFirst({
        where: { role: 'admin', password: adminPassword, active: true },
      });

      if (!admin) {
        res.status(403).json({ error: 'Invalid admin credentials' });
        return;
      }
    }

    // Update password
    await prisma.user.update({
      where: { id: user.id },
      data: { password: newPassword },
    });

    res.json({ message: 'Password reset successfully' });
  } catch (error: any) {
    console.error('Password reset error:', error);
    res.status(500).json({ error: 'Failed to reset password' });
  }
};

// Change password (for logged-in users)
export const changePassword = async (req: any, res: Response): Promise<void> => {
  try {
    const { currentPassword, newPassword } = req.body;
    const userId = req.user.userId;

    if (!currentPassword || !newPassword) {
      res.status(400).json({ error: 'Current password and new password are required' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // Verify current password
    if (user.password !== currentPassword) {
      res.status(401).json({ error: 'Current password is incorrect' });
      return;
    }

    // Update password
    await prisma.user.update({
      where: { id: userId },
      data: { password: newPassword },
    });

    res.json({ message: 'Password changed successfully' });
  } catch (error: any) {
    console.error('Change password error:', error);
    res.status(500).json({ error: 'Failed to change password' });
  }
};

// Both generateSimpleToken and verifySimpleToken are exported above
