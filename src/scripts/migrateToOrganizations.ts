import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function migrateToOrganizations() {
  console.log('🚀 Starting organization migration...');
  
  try {
    // Step 1: Create default organization "EagleEye Test Account"
    console.log('📦 Creating default organization...');
    
    let defaultOrg = await prisma.organization.findFirst({
      where: { slug: 'eagleeye-test-account' },
    });

    if (!defaultOrg) {
      defaultOrg = await prisma.organization.create({
        data: {
          name: 'EagleEye Test Account',
          slug: 'eagleeye-test-account',
          plan: 'free',
          status: 'active',
          maxUsers: 1000,
          maxProjects: 10000,
          maxStorageGB: 100,
        },
      });
      console.log(`✅ Created default organization: ${defaultOrg.name} (${defaultOrg.id})`);
    } else {
      console.log(`✅ Default organization already exists: ${defaultOrg.name} (${defaultOrg.id})`);
    }

    // Step 2: Update all users without organizationId
    console.log('👥 Updating users...');
    const usersWithoutOrg = await prisma.user.findMany({
      where: {
        OR: [
          { organizationId: null },
          { organizationId: undefined },
        ],
      },
    });

    console.log(`📊 Found ${usersWithoutOrg.length} users without organizationId`);

    if (usersWithoutOrg.length > 0) {
      const updateResult = await prisma.user.updateMany({
        where: {
          OR: [
            { organizationId: null },
            { organizationId: undefined },
          ],
        },
        data: {
          organizationId: defaultOrg.id,
        },
      });
      console.log(`✅ Updated ${updateResult.count} users with organizationId`);
    }

    // Step 3: Update all projects without organizationId
    console.log('📁 Updating projects...');
    const projectsWithoutOrg = await prisma.project.findMany({
      where: {
        OR: [
          { organizationId: null },
          { organizationId: undefined },
        ],
      },
    });

    console.log(`📊 Found ${projectsWithoutOrg.length} projects without organizationId`);

    if (projectsWithoutOrg.length > 0) {
      const updateResult = await prisma.project.updateMany({
        where: {
          OR: [
            { organizationId: null },
            { organizationId: undefined },
          ],
        },
        data: {
          organizationId: defaultOrg.id,
        },
      });
      console.log(`✅ Updated ${updateResult.count} projects with organizationId`);
    }

    // Step 4: Update all departments without organizationId
    console.log('🏢 Updating departments...');
    const departmentsWithoutOrg = await prisma.department.findMany({
      where: {
        OR: [
          { organizationId: null },
          { organizationId: undefined },
        ],
      },
    });

    console.log(`📊 Found ${departmentsWithoutOrg.length} departments without organizationId`);

    if (departmentsWithoutOrg.length > 0) {
      const updateResult = await prisma.department.updateMany({
        where: {
          OR: [
            { organizationId: null },
            { organizationId: undefined },
          ],
        },
        data: {
          organizationId: defaultOrg.id,
        },
      });
      console.log(`✅ Updated ${updateResult.count} departments with organizationId`);
    }

    // Step 5: Create default feature flags for the organization
    console.log('🎛️  Creating default feature flags...');
    const defaultFeatures = [
      { key: 'tasks', enabled: true },
      { key: 'documents', enabled: true },
      { key: 'my_tasks', enabled: true },
      { key: 'approval_bucket', enabled: true },
      { key: 'waiting_on', enabled: true },
      { key: 'resubmission', enabled: true },
    ];

    for (const feature of defaultFeatures) {
      await prisma.organizationFeature.upsert({
        where: {
          organizationId_featureKey: {
            organizationId: defaultOrg.id,
            featureKey: feature.key,
          },
        },
        update: {
          enabled: feature.enabled,
        },
        create: {
          organizationId: defaultOrg.id,
          featureKey: feature.key,
          enabled: feature.enabled,
        },
      });
    }
    console.log(`✅ Created ${defaultFeatures.length} default feature flags`);

    // Step 6: Create default subscription
    console.log('💳 Creating default subscription...');
    const existingSubscription = await prisma.subscription.findFirst({
      where: { organizationId: defaultOrg.id },
    });

    if (!existingSubscription) {
      const subscription = await prisma.subscription.create({
        data: {
          organizationId: defaultOrg.id,
          plan: 'free',
          status: 'active',
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days
        },
      });
      console.log(`✅ Created default subscription: ${subscription.id}`);
    } else {
      console.log(`✅ Default subscription already exists: ${existingSubscription.id}`);
    }

    // Step 7: Verify migration
    const userCount = await prisma.user.count({
      where: { organizationId: defaultOrg.id },
    });
    const projectCount = await prisma.project.count({
      where: { organizationId: defaultOrg.id },
    });
    const departmentCount = await prisma.department.count({
      where: { organizationId: defaultOrg.id },
    });
    const featureCount = await prisma.organizationFeature.count({
      where: { organizationId: defaultOrg.id },
    });

    console.log('\n✅ Migration Complete!');
    console.log(`   Organization: ${defaultOrg.name}`);
    console.log(`   Users assigned: ${userCount}`);
    console.log(`   Projects assigned: ${projectCount}`);
    console.log(`   Departments assigned: ${departmentCount}`);
    console.log(`   Features configured: ${featureCount}`);

  } catch (error: any) {
    console.error('❌ Migration failed:', error);
    throw error;
  } finally {
    await prisma.$disconnect();
  }
}

// Run the migration
migrateToOrganizations()
  .then(() => {
    console.log('✨ Migration script completed successfully');
    process.exit(0);
  })
  .catch((error) => {
    console.error('💥 Migration script failed:', error);
    process.exit(1);
  });

