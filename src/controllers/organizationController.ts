import { Request, Response } from 'express';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';
import { getOrganizationUsage } from '../services/userLimitService';
import { signAuthToken } from '../utils/jwt';
import { hashPassword } from '../utils/password';
import {
  isOpenPublicRegistrationEnabled,
  sendPublicRegistrationDisabled,
} from '../utils/publicRegistration';
import { ensureOrganizationFeatures } from '../utils/organizationFeatures';

// Get current user's organization
export const getCurrentOrganization = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    const organization = await prisma.organization.findUnique({
      where: { id: organizationId },
      include: {
        subscriptions: {
          where: { status: 'active' },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });

    if (!organization) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    const usage = await getOrganizationUsage(organizationId);

    res.json({
      organization,
      usage,
    });
  } catch (error: any) {
    console.error('Get organization error:', error);
    res.status(500).json({ error: 'Failed to fetch organization' });
  }
};

// Get organization features
export const getOrganizationFeatures = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    await ensureOrganizationFeatures(organizationId);

    const features = await prisma.organizationFeature.findMany({
      where: { organizationId },
      orderBy: { featureKey: 'asc' },
    });

    res.json({ features });
  } catch (error: any) {
    console.error('Get features error:', error);
    res.status(500).json({ error: 'Failed to fetch features' });
  }
};

// Update organization settings
export const updateOrganizationSettings = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const { name, settings } = req.body;

    if (!organizationId) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    // Only admins can update organization settings
    if (req.user?.role !== 'admin' && !req.user?.isSuperAdmin) {
      res.status(403).json({ error: 'Insufficient permissions' });
      return;
    }

    const existing = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { settings: true },
    });

    let mergedSettings: Record<string, unknown> = {};
    if (existing?.settings) {
      try {
        mergedSettings = JSON.parse(existing.settings) as Record<string, unknown>;
      } catch {
        mergedSettings = {};
      }
    }

    const updated = await prisma.organization.update({
      where: { id: organizationId },
      data: {
        ...(name && { name }),
        ...(settings &&
          typeof settings === 'object' &&
          !Array.isArray(settings) && {
            settings: JSON.stringify({ ...mergedSettings, ...(settings as Record<string, unknown>) }),
          }),
      },
    });

    res.json(updated);
  } catch (error: any) {
    console.error('Update organization error:', error);
    res.status(500).json({ error: 'Failed to update organization' });
  }
};

// Public endpoint - Organization signup (creates org + admin user)
export const signupOrganization = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    if (!isOpenPublicRegistrationEnabled()) {
      sendPublicRegistrationDisabled(res);
      return;
    }

    const { 
      organizationName, 
      organizationSlug, 
      adminName, 
      adminEmail, 
      adminPassword,
      billingEmail 
    } = req.body;

    // Validation
    if (!organizationName || !organizationSlug || !adminName || !adminEmail || !adminPassword) {
      res.status(400).json({ error: 'All fields are required' });
      return;
    }

    if (typeof adminPassword !== 'string' || adminPassword.length < 8) {
      res.status(400).json({ error: 'Admin password must be at least 8 characters long' });
      return;
    }

    // Validate slug format
    const slugRegex = /^[a-z0-9-]+$/;
    if (!slugRegex.test(organizationSlug)) {
      res.status(400).json({ error: 'Organization slug must contain only lowercase letters, numbers, and hyphens' });
      return;
    }

    // Check if slug exists
    const existingOrg = await prisma.organization.findUnique({
      where: { slug: organizationSlug },
    });

    if (existingOrg) {
      res.status(400).json({ 
        error: 'Organization slug already taken',
        message: `The slug "${organizationSlug}" is already in use. Please choose a different slug.`
      });
      return;
    }

    // Check if admin email exists
    const existingUser = await prisma.user.findUnique({
      where: { email: adminEmail },
    });

    if (existingUser) {
      res.status(400).json({ 
        error: 'Email already registered',
        message: 'This email address is already associated with an account. Please use a different email or sign in instead.'
      });
      return;
    }

    // Get free plan
    const freePlan = await prisma.subscriptionPlan.findUnique({
      where: { slug: 'free' },
    });

    if (!freePlan) {
      console.error('Free plan not found in database');
      res.status(500).json({ error: 'Free plan not configured. Please contact support.' });
      return;
    }

    console.log('Free plan found:', { id: freePlan.id, name: freePlan.name, features: freePlan.features });

    // Create organization with free plan
    let organization;
    try {
      organization = await prisma.organization.create({
        data: {
          name: organizationName,
          slug: organizationSlug,
          plan: 'free',
          planId: freePlan.id,
          status: 'active',
          maxUsers: freePlan.maxUsers,
          maxProjects: freePlan.maxProjects,
          maxStorageGB: freePlan.maxStorageGB,
          defaultApprovalType: freePlan.defaultApprovalType || '360',
          billingEmail: billingEmail || adminEmail,
        },
      });
      console.log('Organization created:', organization.id);
    } catch (orgError: any) {
      console.error('Failed to create organization:', orgError);
      if (orgError.code === 'P2002') {
        res.status(400).json({ error: 'Organization slug already exists. Please choose a different slug.' });
        return;
      }
      throw orgError;
    }

    // Create subscription
    try {
      await prisma.subscription.create({
        data: {
          organizationId: organization.id,
          plan: 'free',
          status: 'active',
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days
        },
      });
      console.log('Subscription created for organization:', organization.id);
    } catch (subError: any) {
      console.error('Failed to create subscription:', subError);
      // Try to clean up organization if subscription fails
      try {
        await prisma.organization.delete({ where: { id: organization.id } });
      } catch (cleanupError) {
        console.error('Failed to cleanup organization after subscription error:', cleanupError);
      }
      throw subError;
    }

    // Create feature flags from plan
    const allPossibleFeatures = [
      'tasks',
      'documents',
      'my_tasks',
      'approval_bucket',
      'waiting_on',
      'resubmission',
      'reports',
      'advanced_analytics',
      'api_access',
      'sso',
      'dedicated_support',
    ];

    try {
      await Promise.all(
        allPossibleFeatures.map((featureKey) =>
          prisma.organizationFeature.create({
            data: {
              organizationId: organization.id,
              featureKey,
              enabled: freePlan.features.includes(featureKey),
            },
          })
        )
      );
      console.log('Feature flags created for organization:', organization.id);
    } catch (featureError: any) {
      console.error('Failed to create feature flags:', featureError);
      // Don't fail the whole signup if features fail - they can be added later
      console.warn('Continuing despite feature flag creation error');
    }

    // Create admin user
    let adminUser;
    try {
      const adminPasswordHash = await hashPassword(adminPassword);
      adminUser = await prisma.user.create({
        data: {
          name: adminName,
          email: adminEmail,
          password: adminPasswordHash,
          role: 'admin',
          organizationId: organization.id,
          active: true,
        },
      });
      console.log('Admin user created:', adminUser.id);
    } catch (userError: any) {
      console.error('Failed to create admin user:', userError);
      if (userError.code === 'P2002') {
        // Try to clean up organization if user email already exists
        try {
          await prisma.organization.delete({ where: { id: organization.id } });
          await prisma.subscription.deleteMany({ where: { organizationId: organization.id } });
          await prisma.organizationFeature.deleteMany({ where: { organizationId: organization.id } });
        } catch (cleanupError) {
          console.error('Failed to cleanup after user creation error:', cleanupError);
        }
        res.status(400).json({ error: 'Email already registered' });
        return;
      }
      throw userError;
    }

    const token = signAuthToken({
      userId: adminUser.id,
      role: adminUser.role,
      organizationId: adminUser.organizationId || undefined,
      tv: 0,
    });
    await prisma.user.update({
      where: { id: adminUser.id },
      data: { lastActivityAt: new Date() },
    });

    res.status(201).json({
      organization: {
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        plan: organization.plan,
      },
      user: {
        id: adminUser.id,
        name: adminUser.name,
        email: adminUser.email,
        role: adminUser.role,
        organizationId: adminUser.organizationId,
      },
      token,
      message: 'Organization created successfully. You can now log in.',
    });
  } catch (error: any) {
    console.error('Organization signup error:', error);
    console.error('Error details:', {
      message: error.message,
      code: error.code,
      meta: error.meta,
      stack: error.stack,
    });
    
    // Provide more detailed error message in development
    const errorMessage = process.env.NODE_ENV === 'development'
      ? `Failed to create organization: ${error.message || 'Unknown error'}`
      : 'Failed to create organization. Please try again or contact support.';
    
    res.status(500).json({ 
      error: errorMessage,
      details: process.env.NODE_ENV === 'development' ? {
        code: error.code,
        meta: error.meta,
      } : undefined,
    });
  }
};

// Check if organization slug is available (public endpoint)
export const checkSlugAvailability = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    if (!isOpenPublicRegistrationEnabled()) {
      sendPublicRegistrationDisabled(res);
      return;
    }

    const { slug } = req.query;

    if (!slug || typeof slug !== 'string') {
      res.status(400).json({ error: 'Slug parameter is required' });
      return;
    }

    // Validate slug format
    const slugRegex = /^[a-z0-9-]+$/;
    if (!slugRegex.test(slug)) {
      res.status(400).json({ 
        available: false,
        error: 'Invalid slug format. Only lowercase letters, numbers, and hyphens are allowed.'
      });
      return;
    }

    const existingOrg = await prisma.organization.findUnique({
      where: { slug },
    });

    res.json({
      available: !existingOrg,
      slug,
      message: existingOrg 
        ? `The slug "${slug}" is already taken. Please choose a different one.`
        : `The slug "${slug}" is available!`
    });
  } catch (error: any) {
    console.error('Check slug availability error:', error);
    res.status(500).json({ error: 'Failed to check slug availability' });
  }
};

