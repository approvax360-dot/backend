import prisma from '../database';
import { getPlanLimits } from './subscriptionPlans';

export interface UserLimitCheck {
  canAdd: boolean;
  currentCount: number;
  maxUsers: number;
  remaining: number;
  message?: string;
}

export const checkUserLimit = async (
  organizationId: string
): Promise<UserLimitCheck> => {
  // Get organization with subscription
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
  });

  if (!organization) {
    return {
      canAdd: false,
      currentCount: 0,
      maxUsers: 0,
      remaining: 0,
      message: 'Organization not found',
    };
  }

  // Get plan limits
  const plan = getPlanLimits(organization.plan);
  const maxUsers = plan.maxUsers === -1 ? Infinity : plan.maxUsers;

  // Count active users in organization
  const currentCount = await prisma.user.count({
    where: {
      organizationId,
      active: true,
    },
  });

  const remaining = maxUsers === Infinity ? Infinity : maxUsers - currentCount;
  const canAdd = remaining > 0;

  return {
    canAdd,
    currentCount,
    maxUsers: maxUsers === Infinity ? -1 : maxUsers,
    remaining: remaining === Infinity ? -1 : remaining,
    message: canAdd
      ? undefined
      : `User limit reached. Current: ${currentCount}/${maxUsers}. Please upgrade your plan.`,
  };
};

export const getOrganizationUsage = async (organizationId: string) => {
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
  });

  if (!organization) {
    throw new Error('Organization not found');
  }

  const plan = getPlanLimits(organization.plan);

  const [userCount, projectCount] = await Promise.all([
    prisma.user.count({
      where: { organizationId, active: true },
    }),
    prisma.project.count({
      where: { organizationId, isArchived: false },
    }),
  ]);

  return {
    users: {
      current: userCount,
      limit: plan.maxUsers === -1 ? null : plan.maxUsers,
      percentage: plan.maxUsers === -1 ? 0 : (userCount / plan.maxUsers) * 100,
    },
    projects: {
      current: projectCount,
      limit: plan.maxProjects === -1 ? null : plan.maxProjects,
      percentage: plan.maxProjects === -1 ? 0 : (projectCount / plan.maxProjects) * 100,
    },
    plan: organization.plan,
    status: organization.status,
  };
};

