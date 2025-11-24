import prisma from '../database';

/**
 * Script to fix missing approval_bucket feature for an organization
 * Usage: npx ts-node src/scripts/fixApprovalBucketFeature.ts <organizationId>
 */
async function fixApprovalBucketFeature(organizationId: string) {
  try {
    console.log(`Checking organization: ${organizationId}`);

    // Verify organization exists
    const organization = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true, name: true, slug: true },
    });

    if (!organization) {
      console.error(`Organization not found: ${organizationId}`);
      process.exit(1);
    }

    console.log(`Organization found: ${organization.name} (${organization.slug})`);

    // Check if feature already exists
    const existingFeature = await prisma.organizationFeature.findUnique({
      where: {
        organizationId_featureKey: {
          organizationId,
          featureKey: 'approval_bucket',
        },
      },
    });

    if (existingFeature) {
      if (existingFeature.enabled) {
        console.log('✅ Feature already exists and is enabled');
        return;
      } else {
        console.log('⚠️  Feature exists but is disabled. Enabling it...');
        await prisma.organizationFeature.update({
          where: {
            organizationId_featureKey: {
              organizationId,
              featureKey: 'approval_bucket',
            },
          },
          data: { enabled: true },
        });
        console.log('✅ Feature enabled successfully');
        return;
      }
    }

    // Create the feature
    console.log('Creating approval_bucket feature...');
    const feature = await prisma.organizationFeature.create({
      data: {
        organizationId,
        featureKey: 'approval_bucket',
        enabled: true,
      },
    });

    console.log('✅ Feature created successfully:', {
      id: feature.id,
      organizationId: feature.organizationId,
      featureKey: feature.featureKey,
      enabled: feature.enabled,
    });

    // List all features for this organization
    const allFeatures = await prisma.organizationFeature.findMany({
      where: { organizationId },
      select: { featureKey: true, enabled: true },
    });

    console.log('\n📋 All features for this organization:');
    allFeatures.forEach((f) => {
      console.log(`  - ${f.featureKey}: ${f.enabled ? '✅ enabled' : '❌ disabled'}`);
    });
  } catch (error: any) {
    console.error('Error fixing feature:', error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

// Get organizationId from command line argument
const organizationId = process.argv[2];

if (!organizationId) {
  console.error('Usage: npx ts-node src/scripts/fixApprovalBucketFeature.ts <organizationId>');
  console.error('\nExample:');
  console.error('  npx ts-node src/scripts/fixApprovalBucketFeature.ts 7a55f90d-3789-4053-a9ce-1dca4a419ed5');
  process.exit(1);
}

fixApprovalBucketFeature(organizationId);


