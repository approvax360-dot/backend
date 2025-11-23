import { Response } from 'express';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';

// Get super admin analytics
export const getSuperAdminAnalytics = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const { period = '30d' } = req.query; // 7d, 30d, 90d, 1y

    // Calculate date range
    const now = new Date();
    const daysAgo = period === '7d' ? 7 : period === '30d' ? 30 : period === '90d' ? 90 : 365;
    const startDate = new Date(now);
    startDate.setDate(startDate.getDate() - daysAgo);

    // Get all organizations
    const [organizations, totalUsers, totalProjects] = await Promise.all([
      prisma.organization.findMany({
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
      prisma.user.count({ where: { active: true } }),
      prisma.project.count({ where: { isArchived: false } }),
    ]);

    // Calculate stats
    const totalOrgs = organizations.length;
    const activeOrgs = organizations.filter((o) => o.status === 'active').length;
    const suspendedOrgs = organizations.filter((o) => o.status === 'suspended').length;

    // Plan distribution
    const planDistribution = organizations.reduce((acc, org) => {
      acc[org.plan] = (acc[org.plan] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    // Organizations created over time
    const orgsByDate = await prisma.organization.groupBy({
      by: ['createdAt'],
      where: {
        createdAt: { gte: startDate },
      },
      _count: true,
    });

    // Users created over time
    const usersByDate = await prisma.user.groupBy({
      by: ['createdAt'],
      where: {
        createdAt: { gte: startDate },
      },
      _count: true,
    });

    // Growth metrics
    const orgsCreated = await prisma.organization.count({
      where: {
        createdAt: { gte: startDate },
      },
    });

    const usersCreated = await prisma.user.count({
      where: {
        createdAt: { gte: startDate },
      },
    });

    // Revenue estimate (based on plan prices)
    const planPrices: Record<string, number> = {
      free: 0,
      starter: 29,
      professional: 99,
      enterprise: 299,
    };

    const monthlyRevenue = organizations.reduce((sum, org) => {
      const price = planPrices[org.plan] || 0;
      return sum + price;
    }, 0);

    res.json({
      overview: {
        totalOrganizations: totalOrgs,
        activeOrganizations: activeOrgs,
        suspendedOrganizations: suspendedOrgs,
        totalUsers,
        totalProjects,
        monthlyRevenue,
      },
      growth: {
        organizationsCreated: orgsCreated,
        usersCreated,
        period: daysAgo,
      },
      distribution: {
        plans: planDistribution,
        status: {
          active: activeOrgs,
          suspended: suspendedOrgs,
          cancelled: organizations.filter((o) => o.status === 'cancelled').length,
        },
      },
      trends: {
        organizations: orgsByDate.map((item) => ({
          date: item.createdAt.toISOString().split('T')[0],
          count: item._count,
        })),
        users: usersByDate.map((item) => ({
          date: item.createdAt.toISOString().split('T')[0],
          count: item._count,
        })),
      },
    });
  } catch (error: any) {
    console.error('Get analytics error:', error);
    res.status(500).json({ error: 'Failed to fetch analytics' });
  }
};

// Get organization-specific analytics
export const getOrganizationAnalytics = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const { id } = req.params;
    const { period = '30d' } = req.query;

    const daysAgo = period === '7d' ? 7 : period === '30d' ? 30 : period === '90d' ? 90 : 365;
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - daysAgo);

    const organization = await prisma.organization.findUnique({
      where: { id },
      include: {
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

    // Get activity over time
    const [usersCreated, projectsCreated, tasksCreated] = await Promise.all([
      prisma.user.count({
        where: {
          organizationId: id,
          createdAt: { gte: startDate },
        },
      }),
      prisma.project.count({
        where: {
          organizationId: id,
          createdAt: { gte: startDate },
        },
      }),
      prisma.task.count({
        where: {
          project: {
            organizationId: id,
          },
          createdAt: { gte: startDate },
          // Note: Tasks might not have organizationId directly
        },
      }),
    ]);

    res.json({
      organization: {
        id: organization.id,
        name: organization.name,
        plan: organization.plan,
        status: organization.status,
      },
      counts: {
        users: organization._count.users,
        projects: organization._count.projects,
        departments: organization._count.departments,
      },
      growth: {
        usersCreated,
        projectsCreated,
        tasksCreated,
        period: daysAgo,
      },
    });
  } catch (error: any) {
    console.error('Get organization analytics error:', error);
    res.status(500).json({ error: 'Failed to fetch organization analytics' });
  }
};

