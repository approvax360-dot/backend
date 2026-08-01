import prisma from '../database';

/** Feature keys managed for every tenant org */
export const STANDARD_ORG_FEATURE_KEYS = [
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
  'project_control',
] as const;

const DEFAULT_ENABLED_FEATURES = [
  'tasks',
  'documents',
  'my_tasks',
  'waiting_on',
  'resubmission',
];

/**
 * Backfill OrganizationFeature rows when an org has none (legacy / failed signup).
 * Enabled set comes from the org's subscription plan when available.
 */
export async function ensureOrganizationFeatures(organizationId: string): Promise<void> {
  const count = await prisma.organizationFeature.count({ where: { organizationId } });
  if (count > 0) return;

  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: {
      plan: true,
      subscriptionPlan: { select: { features: true } },
    },
  });

  const planFeatures =
    org?.subscriptionPlan?.features && org.subscriptionPlan.features.length > 0
      ? org.subscriptionPlan.features
      : org?.plan === 'enterprise' || org?.plan === 'professional' || org?.plan === 'starter'
        ? [...DEFAULT_ENABLED_FEATURES, 'approval_bucket']
        : DEFAULT_ENABLED_FEATURES;

  await Promise.all(
    STANDARD_ORG_FEATURE_KEYS.map((featureKey) =>
      prisma.organizationFeature.upsert({
        where: {
          organizationId_featureKey: { organizationId, featureKey },
        },
        create: {
          organizationId,
          featureKey,
          enabled: planFeatures.includes(featureKey),
        },
        update: {},
      })
    )
  );

  console.log('[OrganizationFeatures] Seeded default features for org', organizationId);
}
