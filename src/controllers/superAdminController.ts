import { Response } from 'express';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';
import { invalidateOrganizationFeatureCache } from '../middleware/featureAccess';
import { getPlanLimits } from '../services/subscriptionPlans';
import { getOrganizationUsage } from '../services/userLimitService';
import { hashPassword } from '../utils/password';

// Get all organizations (Super Admin only)
export const getAllOrganizations = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const { search, status, plan, page = 1, limit = 20 } = req.query;

    const where: any = {};

    if (search) {
      where.OR = [
        { name: { contains: search as string, mode: 'insensitive' } },
        { slug: { contains: search as string, mode: 'insensitive' } },
      ];
    }

    if (status) {
      where.status = status;
    }

    if (plan) {
      where.plan = plan;
    }

    const skip = (Number(page) - 1) * Number(limit);

    const [organizations, total] = await Promise.all([
      prisma.organization.findMany({
        where,
        skip,
        take: Number(limit),
        orderBy: { createdAt: 'desc' },
        include: {
          _count: {
            select: {
              users: true,
              projects: true,
            },
          },
          subscriptions: {
            where: { status: 'active' },
            take: 1,
          },
        },
      }),
      prisma.organization.count({ where }),
    ]);

    res.json({
      organizations,
      pagination: {
        total,
        page: Number(page),
        limit: Number(limit),
        totalPages: Math.ceil(total / Number(limit)),
      },
    });
  } catch (error: any) {
    console.error('Get organizations error:', error);
    res.status(500).json({ error: 'Failed to fetch organizations' });
  }
};

// Get organization by ID (Super Admin only)
export const getOrganizationById = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const { id } = req.params;

    const organization = await prisma.organization.findUnique({
      where: { id },
      include: {
        users: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            active: true,
            createdAt: true,
          },
          take: 10,
        },
        projects: {
          select: {
            id: true,
            name: true,
            isArchived: true,
            createdAt: true,
          },
          take: 10,
        },
        subscriptions: {
          orderBy: { createdAt: 'desc' },
        },
        organizationFeatures: true,
        _count: {
          select: {
            users: true,
            projects: true,
            departments: true,
          },
        },
      },
    });

    if (!organization) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    const usage = await getOrganizationUsage(id);

    res.json({
      organization,
      usage,
    });
  } catch (error: any) {
    console.error('Get organization error:', error);
    res.status(500).json({ error: 'Failed to fetch organization' });
  }
};

// Create organization (Super Admin only)
export const createOrganization = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const { 
      name, 
      slug, 
      plan = 'free', 
      billingEmail,
      // Optional admin user fields
      adminName,
      adminEmail,
      adminPassword,
    } = req.body;

    if (!name || !slug) {
      res.status(400).json({ error: 'Name and slug are required' });
      return;
    }

    // Validate slug format
    const slugRegex = /^[a-z0-9-]+$/;
    if (!slugRegex.test(slug)) {
      res.status(400).json({ error: 'Invalid slug format. Only lowercase letters, numbers, and hyphens are allowed.' });
      return;
    }

    // If admin details provided, validate them
    if (adminName || adminEmail || adminPassword) {
      if (!adminName || !adminEmail || !adminPassword) {
        res.status(400).json({ 
          error: 'If creating admin user, name, email, and password are all required' 
        });
        return;
      }

      if (typeof adminPassword !== 'string' || adminPassword.length < 8) {
        res.status(400).json({ error: 'Admin password must be at least 8 characters long' });
        return;
      }

      // Check if admin email already exists
      const existingUser = await prisma.user.findUnique({
        where: { email: adminEmail },
      });

      if (existingUser) {
        res.status(400).json({ 
          error: 'Admin email already registered. Please use a different email address.',
          field: 'email',
        });
        return;
      }
    }

    // Check if slug already exists
    const existing = await prisma.organization.findUnique({
      where: { slug },
    });

    if (existing) {
      res.status(400).json({ 
        error: 'Organization slug already exists. Please choose a different slug.',
        field: 'slug',
      });
      return;
    }

    // Get plan limits from hardcoded service (always works)
    const planLimits = getPlanLimits(plan);

    // Try to get subscription plan from database (optional - for planId and features)
    let subscriptionPlan = null;
    try {
      subscriptionPlan = await prisma.subscriptionPlan.findUnique({
        where: { slug: plan },
      });
    } catch (planError: any) {
      console.warn(`Could not fetch plan from database: ${planError.message}`);
      // Continue without planId - use hardcoded limits
    }

    // Use database plan features if available, otherwise use hardcoded plan limits
    const defaultApprovalType = subscriptionPlan?.defaultApprovalType || '360';
    const planFeatures = subscriptionPlan?.features || planLimits.features || [];

    // Build organization data
    // For domain: use slug as domain if not provided (to avoid unique constraint issues with null)
    // This ensures each org has a unique domain value, even if not explicitly set
    const organizationData: any = {
      name,
      slug,
      plan,
      planId: subscriptionPlan?.id || null,
      status: 'active',
      maxUsers: planLimits.maxUsers,
      maxProjects: planLimits.maxProjects,
      maxStorageGB: planLimits.maxStorageGB,
      defaultApprovalType,
      billingEmail: billingEmail || null,
      domain: slug, // Use slug as default domain to avoid unique constraint violation with null
    };
    
    const organization = await prisma.organization.create({
      data: organizationData,
    });

    // Create default subscription
    await prisma.subscription.create({
      data: {
        organizationId: organization.id,
        plan,
        status: 'active',
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    });

    // Create feature flags based on plan features
    // If plan has features defined, use those; otherwise use defaults
    const defaultFeatures = [
      'tasks',
      'documents',
      'my_tasks',
      'waiting_on',
      'resubmission',
    ];

    // Always include approval_bucket in the list, but only enable if in plan features
    const allPossibleFeatures = [
      'tasks',
      'documents',
      'my_tasks',
      'approval_bucket',
      'waiting_on',
      'resubmission',
    ];

    const featuresToEnable = (planFeatures && planFeatures.length > 0) ? planFeatures : defaultFeatures;

    await Promise.all(
      allPossibleFeatures.map((featureKey) =>
        prisma.organizationFeature.create({
          data: {
            organizationId: organization.id,
            featureKey,
            enabled: featuresToEnable.includes(featureKey),
          },
        })
      )
    );

    // Create admin user if details provided
    let adminUser = null;
    if (adminName && adminEmail && adminPassword) {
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
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            organizationId: true,
          },
        });
        console.log('Admin user created:', adminUser.id);
      } catch (userError: any) {
        console.error('Failed to create admin user:', userError);
        // Don't fail the whole operation - org is already created
        // Just log the error and continue
        if (userError.code === 'P2002') {
          console.warn('Admin user email already exists, skipping user creation');
        }
      }
    }

    res.status(201).json({
      organization,
      adminUser: adminUser ? {
        id: adminUser.id,
        name: adminUser.name,
        email: adminUser.email,
        role: adminUser.role,
      } : null,
      message: adminUser 
        ? 'Organization and admin user created successfully'
        : 'Organization created successfully. Admin user can be added later.',
    });
  } catch (error: any) {
    console.error('Create organization error:', error);
    console.error('Error details:', {
      message: error.message,
      code: error.code,
      meta: error.meta,
      stack: error.stack,
    });
    // Safely log request body - variables may not be in scope if error occurred early
    try {
      const { name: reqName, slug: reqSlug, plan: reqPlan, billingEmail: reqBillingEmail, adminName: reqAdminName, adminEmail: reqAdminEmail, adminPassword: reqAdminPassword } = req.body;
      console.error('Request body:', {
        name: reqName,
        slug: reqSlug,
        plan: reqPlan,
        billingEmail: reqBillingEmail ? '***' : null,
        adminName: reqAdminName ? '***' : null,
        adminEmail: reqAdminEmail ? '***' : null,
        hasAdminPassword: !!reqAdminPassword,
      });
    } catch (logError) {
      console.error('Could not log request body:', logError);
      console.error('Raw request body:', req.body);
    }
    
    // Handle Prisma unique constraint violations
    if (error.code === 'P2002') {
      const target = error.meta?.target || [];
      const field = Array.isArray(target) ? target[0] : target;
      
      // Map Prisma field names to user-friendly names
      let fieldName = field;
      if (field === 'organizations_domain_key' || field === 'domain') {
        fieldName = 'domain';
      } else if (field === 'organizations_slug_key' || field === 'slug') {
        fieldName = 'slug';
      } else if (field === 'users_email_key' || field === 'email') {
        fieldName = 'email';
      }
      
      let errorMessage = 'Field already exists';
      if (fieldName === 'slug') {
        errorMessage = 'Organization slug already exists. Please choose a different slug.';
      } else if (fieldName === 'email') {
        errorMessage = 'Email address already exists. Please use a different email.';
      } else if (fieldName === 'domain') {
        errorMessage = 'Domain already exists. Please use a different domain or leave it empty.';
      } else if (field) {
        errorMessage = `${fieldName.charAt(0).toUpperCase() + fieldName.slice(1)} already exists.`;
      }
      
      console.error('Unique constraint violation:', {
        field,
        fieldName,
        target: error.meta?.target,
        model: error.meta?.model,
      });
      
      res.status(400).json({ 
        error: errorMessage,
        field: fieldName || 'unknown',
        details: error.meta,
      });
      return;
    }
    
    // Handle Prisma foreign key violations
    if (error.code === 'P2003') {
      res.status(400).json({ 
        error: 'Invalid reference. One of the provided IDs does not exist.',
        details: error.meta,
      });
      return;
    }
    
    // Provide more detailed error message
    const errorMessage = process.env.NODE_ENV === 'development'
      ? `Failed to create organization: ${error.message || 'Unknown error'}`
      : 'Failed to create organization. Please try again or contact support.';
    
    const statusCode = error.code?.startsWith('P') ? 400 : 500;
    
    res.status(statusCode).json({ 
      error: errorMessage,
      details: process.env.NODE_ENV === 'development' ? {
        code: error.code,
        meta: error.meta,
        message: error.message,
      } : undefined,
    });
  }
};

// Update organization (Super Admin only)
export const updateOrganization = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, slug, plan, status, maxUsers, maxProjects, maxStorageGB, defaultApprovalType, billingEmail } = req.body;

    const organization = await prisma.organization.findUnique({
      where: { id },
    });

    if (!organization) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    const updateData: any = {};

    if (name) updateData.name = name;
    if (slug) updateData.slug = slug;
    if (status) updateData.status = status;
    if (billingEmail !== undefined) updateData.billingEmail = billingEmail;

    // If plan is provided, update limits from plan
    if (plan) {
      const planLimits = getPlanLimits(plan);
      updateData.plan = plan;
      updateData.maxUsers = planLimits.maxUsers;
      updateData.maxProjects = planLimits.maxProjects;
      updateData.maxStorageGB = planLimits.maxStorageGB;
    } else {
      // Allow custom limits if plan not specified
      if (maxUsers !== undefined) updateData.maxUsers = maxUsers;
      if (maxProjects !== undefined) updateData.maxProjects = maxProjects;
      if (maxStorageGB !== undefined) updateData.maxStorageGB = maxStorageGB;
    }
    if (defaultApprovalType !== undefined) updateData.defaultApprovalType = defaultApprovalType;

    const updated = await prisma.organization.update({
      where: { id },
      data: updateData,
    });

    res.json(updated);
  } catch (error: any) {
    console.error('Update organization error:', error);
    res.status(500).json({ error: 'Failed to update organization' });
  }
};

// Suspend organization (Super Admin only)
export const suspendOrganization = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const { id } = req.params;

    const organization = await prisma.organization.update({
      where: { id },
      data: { status: 'suspended' },
    });

    res.json(organization);
  } catch (error: any) {
    console.error('Suspend organization error:', error);
    res.status(500).json({ error: 'Failed to suspend organization' });
  }
};

// Activate organization (Super Admin only)
export const activateOrganization = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const { id } = req.params;

    const organization = await prisma.organization.update({
      where: { id },
      data: { status: 'active' },
    });

    res.json(organization);
  } catch (error: any) {
    console.error('Activate organization error:', error);
    res.status(500).json({ error: 'Failed to activate organization' });
  }
};

// Update organization features (Super Admin only)
export const updateOrganizationFeatures = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const { id } = req.params;
    const { features } = req.body; // Array of { featureKey, enabled }

    if (!Array.isArray(features)) {
      res.status(400).json({ error: 'Features must be an array' });
      return;
    }

    // Update or create features
    await Promise.all(
      features.map((feature: { featureKey: string; enabled: boolean }) =>
        prisma.organizationFeature.upsert({
          where: {
            organizationId_featureKey: {
              organizationId: id,
              featureKey: feature.featureKey,
            },
          },
          update: {
            enabled: feature.enabled,
          },
          create: {
            organizationId: id,
            featureKey: feature.featureKey,
            enabled: feature.enabled,
          },
        })
      )
    );

    invalidateOrganizationFeatureCache(id);

    const updatedFeatures = await prisma.organizationFeature.findMany({
      where: { organizationId: id },
    });

    res.json({ features: updatedFeatures });
  } catch (error: any) {
    console.error('Update features error:', error);
    res.status(500).json({ error: 'Failed to update features' });
  }
};

// Create admin user for an organization
export const createOrganizationAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, email, password } = req.body;

    if (!name || !email || !password) {
      res.status(400).json({ 
        error: 'Name, email, and password are required' 
      });
      return;
    }

    if (typeof password !== 'string' || password.length < 8) {
      res.status(400).json({
        error: 'Password must be at least 8 characters long',
      });
      return;
    }

    // Verify organization exists
    const organization = await prisma.organization.findUnique({
      where: { id },
    });

    if (!organization) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    // Check if user already exists
    const existingUser = await prisma.user.findUnique({
      where: { email },
    });

    if (existingUser) {
      res.status(400).json({ 
        error: 'Email already exists. Use update endpoint to reset password.' 
      });
      return;
    }

    // Check if organization already has an admin
    const existingAdmin = await prisma.user.findFirst({
      where: {
        organizationId: id,
        role: 'admin',
      },
    });

    if (existingAdmin) {
      res.status(400).json({ 
        error: 'Organization already has an admin user. Use update endpoint to modify.',
        existingAdminId: existingAdmin.id,
      });
      return;
    }

    const passwordHash = await hashPassword(password);

    const adminUser = await prisma.user.create({
      data: {
        name,
        email,
        password: passwordHash,
        role: 'admin',
        organizationId: id,
        active: true,
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        organizationId: true,
        active: true,
        createdAt: true,
      },
    });

    res.status(201).json({
      message: 'Admin user created successfully',
      user: adminUser,
    });
  } catch (error: any) {
    console.error('Create organization admin error:', error);
    res.status(500).json({ error: 'Failed to create admin user' });
  }
};

// Update admin user for an organization (reset password, update details)
export const updateOrganizationAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, email, password, userId } = req.body;

    // Verify organization exists
    const organization = await prisma.organization.findUnique({
      where: { id },
    });

    if (!organization) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    // Find admin user for this organization
    let adminUser;
    if (userId) {
      // Update specific user
      adminUser = await prisma.user.findFirst({
        where: {
          id: userId,
          organizationId: id,
          role: 'admin',
        },
      });
    } else {
      // Find any admin user in the organization
      adminUser = await prisma.user.findFirst({
        where: {
          organizationId: id,
          role: 'admin',
        },
      });
    }

    if (!adminUser) {
      res.status(404).json({ 
        error: 'No admin user found for this organization. Use create endpoint to create one.' 
      });
      return;
    }

    // Build update data
    const updateData: any = {};
    if (name !== undefined) updateData.name = name;
    if (email !== undefined) {
      // Check if new email already exists (and is not the current user)
      const emailExists = await prisma.user.findFirst({
        where: {
          email,
          id: { not: adminUser.id },
        },
      });
      if (emailExists) {
        res.status(400).json({ error: 'Email already exists' });
        return;
      }
      updateData.email = email;
    }
    if (password !== undefined) {
      if (typeof password !== 'string' || password.length < 8) {
        res.status(400).json({ error: 'Password must be at least 8 characters long' });
        return;
      }
      updateData.password = await hashPassword(password);
      updateData.tokenVersion = { increment: 1 };
    }
    const updatedUser = await prisma.user.update({
      where: { id: adminUser.id },
      data: updateData,
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        organizationId: true,
        active: true,
        updatedAt: true,
      },
    });

    res.json({
      message: 'Admin user updated successfully',
      user: updatedUser,
    });
  } catch (error: any) {
    console.error('Update organization admin error:', error);
    res.status(500).json({ error: 'Failed to update admin user' });
  }
};

