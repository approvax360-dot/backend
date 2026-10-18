import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { invalidateOrganizationFeatureCache } from '../middleware/featureAccess';
import prisma from '../database';
import { getOrganizationUsage } from '../services/userLimitService';

// Upgrade organization plan (without payment - direct upgrade)
export const upgradePlan = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const { planSlug } = req.body;

    if (!organizationId) {
      res.status(403).json({ error: 'Organization access required' });
      return;
    }

    if (!planSlug) {
      res.status(400).json({ error: 'Plan slug is required' });
      return;
    }

    // Only admins can upgrade
    if (req.user?.role !== 'admin' && !req.user?.isSuperAdmin) {
      res.status(403).json({ error: 'Admin access required' });
      return;
    }

    // Get current organization
    const organization = await prisma.organization.findUnique({
      where: { id: organizationId },
      include: {
        subscriptionPlan: true,
      },
    });

    if (!organization) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    // Get new plan
    const newPlan = await prisma.subscriptionPlan.findUnique({
      where: { slug: planSlug },
    });

    if (!newPlan) {
      res.status(400).json({ error: 'Invalid plan' });
      return;
    }

    if (!newPlan.isActive) {
      res.status(400).json({ error: 'Plan is not available' });
      return;
    }

    // Check if already on this plan
    if (organization.plan === planSlug) {
      res.status(400).json({ error: 'Already on this plan' });
      return;
    }

    // Get current usage
    const usage = await getOrganizationUsage(organizationId);

    // Validate limits - can't downgrade if usage exceeds new plan limits
    if (newPlan.maxUsers !== -1 && usage.users.current > newPlan.maxUsers) {
      res.status(400).json({
        error: 'Cannot downgrade',
        message: `You have ${usage.users.current} users, but ${newPlan.name} plan allows only ${newPlan.maxUsers} users.`,
        currentUsers: usage.users.current,
        planMaxUsers: newPlan.maxUsers,
      });
      return;
    }

    if (newPlan.maxProjects !== -1 && usage.projects.current > newPlan.maxProjects) {
      res.status(400).json({
        error: 'Cannot downgrade',
        message: `You have ${usage.projects.current} projects, but ${newPlan.name} plan allows only ${newPlan.maxProjects} projects.`,
        currentProjects: usage.projects.current,
        planMaxProjects: newPlan.maxProjects,
      });
      return;
    }

    // Update organization plan
    const updatedOrg = await prisma.organization.update({
      where: { id: organizationId },
      data: {
        plan: planSlug,
        planId: newPlan.id,
        maxUsers: newPlan.maxUsers,
        maxProjects: newPlan.maxProjects,
        maxStorageGB: newPlan.maxStorageGB,
        defaultApprovalType: newPlan.defaultApprovalType || organization.defaultApprovalType,
      },
    });

    // Update or create subscription
    const existingSubscription = await prisma.subscription.findFirst({
      where: {
        organizationId,
        status: 'active',
      },
    });

    if (existingSubscription) {
      // Update existing subscription
      await prisma.subscription.update({
        where: { id: existingSubscription.id },
        data: {
          plan: planSlug,
          status: 'active',
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days
        },
      });
    } else {
      // Create new subscription
      await prisma.subscription.create({
        data: {
          organizationId,
          plan: planSlug,
          status: 'active',
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        },
      });
    }

    // Update feature flags based on new plan
    const allFeatures = [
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

    await Promise.all(
      allFeatures.map((featureKey) =>
        prisma.organizationFeature.upsert({
          where: {
            organizationId_featureKey: {
              organizationId,
              featureKey,
            },
          },
          update: {
            enabled: newPlan.features.includes(featureKey),
          },
          create: {
            organizationId,
            featureKey,
            enabled: newPlan.features.includes(featureKey),
          },
        })
      )
    );

    invalidateOrganizationFeatureCache(organizationId);

    res.json({
      organization: updatedOrg,
      message: `Successfully upgraded to ${newPlan.name} plan`,
      newPlan: {
        name: newPlan.name,
        slug: newPlan.slug,
        price: newPlan.price,
        currency: newPlan.currency,
        maxUsers: newPlan.maxUsers,
        maxProjects: newPlan.maxProjects,
        maxStorageGB: newPlan.maxStorageGB,
      },
    });
  } catch (error: any) {
    console.error('Upgrade error:', error);
    res.status(500).json({ error: 'Failed to upgrade plan' });
  }
};

// Get available plans for upgrade
export const getAvailablePlans = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      res.status(403).json({ error: 'Organization access required' });
      return;
    }

    const organization = await prisma.organization.findUnique({
      where: { id: organizationId },
    });

    if (!organization) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    // Get all active plans
    const plans = await prisma.subscriptionPlan.findMany({
      where: { isActive: true },
      orderBy: { sortOrder: 'asc' },
    });

    // Get current usage
    const usage = await getOrganizationUsage(organizationId);

    // Filter plans that can accommodate current usage
    const availablePlans = plans.filter((plan) => {
      if (plan.maxUsers !== -1 && usage.users.current > plan.maxUsers) {
        return false;
      }
      if (plan.maxProjects !== -1 && usage.projects.current > plan.maxProjects) {
        return false;
      }
      return true;
    });

    res.json({
      currentPlan: organization.plan,
      currentUsage: usage,
      availablePlans: availablePlans.map((plan) => ({
        id: plan.id,
        name: plan.name,
        slug: plan.slug,
        price: plan.price,
        currency: plan.currency,
        maxUsers: plan.maxUsers,
        maxProjects: plan.maxProjects,
        maxStorageGB: plan.maxStorageGB,
        features: plan.features,
        description: plan.description,
        defaultApprovalType: plan.defaultApprovalType,
        isCurrentPlan: plan.slug === organization.plan,
        canUpgrade: plan.slug !== organization.plan,
      })),
    });
  } catch (error: any) {
    console.error('Get plans error:', error);
    res.status(500).json({ error: 'Failed to fetch plans' });
  }
};

