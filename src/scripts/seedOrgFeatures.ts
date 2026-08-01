import { ensureOrganizationFeatures } from '../utils/organizationFeatures';
import prisma from '../database';

const orgId = process.argv[2] ?? '1beff56c-c139-4550-b1a5-d31f792b3222';

async function main() {
  await ensureOrganizationFeatures(orgId);
  await prisma.organizationFeature.updateMany({
    where: { organizationId: orgId, featureKey: 'approval_bucket' },
    data: { enabled: true },
  });
  const features = await prisma.organizationFeature.findMany({
    where: { organizationId: orgId },
    select: { featureKey: true, enabled: true },
    orderBy: { featureKey: 'asc' },
  });
  console.log(JSON.stringify(features, null, 2));
}

main().finally(() => prisma.$disconnect());
