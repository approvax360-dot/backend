import { Response } from 'express';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';

// Get all subscription plans
export const getAllPlans = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { active } = req.query;
    
    const where: any = {};
    if (active === 'true') {
      where.isActive = true;
    }

    const plans = await prisma.subscriptionPlan.findMany({
      where,
      orderBy: [
        { sortOrder: 'asc' },
        { createdAt: 'asc' },
      ],
    });

    res.json({ plans });
  } catch (error: any) {
    console.error('Get plans error:', error);
    res.status(500).json({ error: 'Failed to fetch subscription plans' });
  }
};

// Get plan by ID
export const getPlanById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const plan = await prisma.subscriptionPlan.findUnique({
      where: { id },
    });

    if (!plan) {
      res.status(404).json({ error: 'Subscription plan not found' });
      return;
    }

    res.json({ plan });
  } catch (error: any) {
    console.error('Get plan error:', error);
    res.status(500).json({ error: 'Failed to fetch subscription plan' });
  }
};

// Create subscription plan
export const createPlan = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const {
      name,
      slug,
      price,
      currency = 'INR',
      maxUsers,
      maxProjects,
      maxStorageGB,
      features = [],
      description,
      defaultApprovalType = '360',
      isActive = true,
      isDefault = false,
      sortOrder = 0,
    } = req.body;

    if (!name || !slug) {
      res.status(400).json({ error: 'Name and slug are required' });
      return;
    }

    // Check if slug already exists
    const existing = await prisma.subscriptionPlan.findUnique({
      where: { slug },
    });

    if (existing) {
      res.status(400).json({ error: 'Plan slug already exists' });
      return;
    }

    // If setting as default, unset other defaults
    if (isDefault) {
      await prisma.subscriptionPlan.updateMany({
        where: { isDefault: true },
        data: { isDefault: false },
      });
    }

    const plan = await prisma.subscriptionPlan.create({
      data: {
        name,
        slug,
        price: price || 0,
        currency,
        maxUsers: maxUsers ?? 5,
        maxProjects: maxProjects ?? 10,
        maxStorageGB: maxStorageGB ?? 1,
        features: features || [],
        description,
        defaultApprovalType,
        isActive,
        isDefault,
        sortOrder,
      },
    });

    res.status(201).json({ plan });
  } catch (error: any) {
    console.error('Create plan error:', error);
    if (error.code === 'P2002') {
      res.status(400).json({ error: 'Plan name or slug already exists' });
      return;
    }
    res.status(500).json({ error: 'Failed to create subscription plan' });
  }
};

// Update subscription plan
export const updatePlan = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const {
      name,
      slug,
      price,
      currency,
      maxUsers,
      maxProjects,
      maxStorageGB,
      features,
      description,
      defaultApprovalType,
      isActive,
      isDefault,
      sortOrder,
    } = req.body;

    // Check if plan exists
    const existing = await prisma.subscriptionPlan.findUnique({
      where: { id },
    });

    if (!existing) {
      res.status(404).json({ error: 'Subscription plan not found' });
      return;
    }

    // If setting as default, unset other defaults
    if (isDefault && !existing.isDefault) {
      await prisma.subscriptionPlan.updateMany({
        where: { isDefault: true },
        data: { isDefault: false },
      });
    }

    const updateData: any = {};
    if (name !== undefined) updateData.name = name;
    if (slug !== undefined) updateData.slug = slug;
    if (price !== undefined) updateData.price = price;
    if (currency !== undefined) updateData.currency = currency;
    if (maxUsers !== undefined) updateData.maxUsers = maxUsers;
    if (maxProjects !== undefined) updateData.maxProjects = maxProjects;
    if (maxStorageGB !== undefined) updateData.maxStorageGB = maxStorageGB;
    if (features !== undefined) updateData.features = features;
    if (description !== undefined) updateData.description = description;
    if (defaultApprovalType !== undefined) updateData.defaultApprovalType = defaultApprovalType;
    if (isActive !== undefined) updateData.isActive = isActive;
    if (isDefault !== undefined) updateData.isDefault = isDefault;
    if (sortOrder !== undefined) updateData.sortOrder = sortOrder;

    const plan = await prisma.subscriptionPlan.update({
      where: { id },
      data: updateData,
    });

    res.json({ plan });
  } catch (error: any) {
    console.error('Update plan error:', error);
    if (error.code === 'P2002') {
      res.status(400).json({ error: 'Plan name or slug already exists' });
      return;
    }
    res.status(500).json({ error: 'Failed to update subscription plan' });
  }
};

// Delete subscription plan
export const deletePlan = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    // Check if plan is being used by any organization
    const organizations = await prisma.organization.count({
      where: { plan: id },
    });

    if (organizations > 0) {
      res.status(400).json({
        error: `Cannot delete plan. It is being used by ${organizations} organization(s)`,
      });
      return;
    }

    await prisma.subscriptionPlan.delete({
      where: { id },
    });

    res.json({ message: 'Subscription plan deleted successfully' });
  } catch (error: any) {
    console.error('Delete plan error:', error);
    res.status(500).json({ error: 'Failed to delete subscription plan' });
  }
};

