export interface SubscriptionPlan {
  id: string;
  name: string;
  price: number;
  maxUsers: number;
  maxProjects: number;
  maxStorageGB: number;
  features: string[];
}

export const SUBSCRIPTION_PLANS: Record<string, SubscriptionPlan> = {
  free: {
    id: 'free',
    name: 'Free',
    price: 0,
    maxUsers: 5,
    maxProjects: 10,
    maxStorageGB: 1,
    features: ['basic_tasks', 'basic_documents'],
  },
  starter: {
    id: 'starter',
    name: 'Starter',
    price: 29,
    maxUsers: 25,
    maxProjects: 50,
    maxStorageGB: 10,
    features: ['all_basic', 'approval_workflows', 'reports'],
  },
  professional: {
    id: 'professional',
    name: 'Professional',
    price: 99,
    maxUsers: 100,
    maxProjects: 200,
    maxStorageGB: 50,
    features: ['all_starter', 'advanced_analytics', 'api_access'],
  },
  enterprise: {
    id: 'enterprise',
    name: 'Enterprise',
    price: 299,
    maxUsers: -1, // -1 means unlimited
    maxProjects: -1,
    maxStorageGB: 200,
    features: ['all_professional', 'sso', 'dedicated_support'],
  },
};

export const getPlanLimits = (planId: string): SubscriptionPlan => {
  return SUBSCRIPTION_PLANS[planId] || SUBSCRIPTION_PLANS.free;
};

export const getAllPlans = (): SubscriptionPlan[] => {
  return Object.values(SUBSCRIPTION_PLANS);
};

