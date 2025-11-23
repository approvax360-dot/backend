import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function seedSubscriptionPlans() {
  console.log('🌱 Seeding subscription plans...');

  try {
    // Free Plan - WITHOUT approval_bucket, default approval: none
    const freePlan = await prisma.subscriptionPlan.upsert({
      where: { slug: 'free' },
      update: {
        name: 'Free',
        price: 0,
        currency: 'INR',
        maxUsers: 5,
        maxProjects: 10,
        maxStorageGB: 1,
        features: [
          'tasks',
          'documents',
          'my_tasks',
          // Note: approval_bucket is NOT included - will be disabled by default
        ],
        description: 'Perfect for small teams getting started (No approval system)',
        defaultApprovalType: 'none', // Default to no approval
        isActive: true,
        isDefault: true,
        sortOrder: 1,
      },
      create: {
        name: 'Free',
        slug: 'free',
        price: 0,
        currency: 'INR',
        maxUsers: 5,
        maxProjects: 10,
        maxStorageGB: 1,
        features: [
          'tasks',
          'documents',
          'my_tasks',
          // Note: approval_bucket is NOT included - will be disabled by default
        ],
        description: 'Perfect for small teams getting started (No approval system)',
        defaultApprovalType: 'none', // Default to no approval
        isActive: true,
        isDefault: true,
        sortOrder: 1,
      },
    });

    console.log(`✅ Free plan created/updated: ${freePlan.name} (${freePlan.id})`);
    console.log(`   Features: ${freePlan.features.join(', ')}`);
    console.log(`   ⚠️  Approval Bucket: DISABLED (not in features list)`);
    console.log(`   ⚠️  Default Approval Type: ${freePlan.defaultApprovalType} (No approval required)`);

    // Basic Plan - WITH approval_bucket, default approval: 360
    const basicPlan = await prisma.subscriptionPlan.upsert({
      where: { slug: 'basic' },
      update: {
        name: 'Basic',
        price: 999,
        currency: 'INR',
        maxUsers: 25,
        maxProjects: 50,
        maxStorageGB: 10,
        features: [
          'tasks',
          'documents',
          'my_tasks',
          'approval_bucket',  // ✅ Approval enabled for Basic plan
          'waiting_on',
          'resubmission',
          'reports',
        ],
        description: 'Ideal for growing teams with advanced features including approvals',
        defaultApprovalType: '360', // Default to 360 approval
        isActive: true,
        isDefault: false,
        sortOrder: 2,
      },
      create: {
        name: 'Basic',
        slug: 'basic',
        price: 999,
        currency: 'INR',
        maxUsers: 25,
        maxProjects: 50,
        maxStorageGB: 10,
        features: [
          'tasks',
          'documents',
          'my_tasks',
          'approval_bucket',  // ✅ Approval enabled for Basic plan
          'waiting_on',
          'resubmission',
          'reports',
        ],
        description: 'Ideal for growing teams with advanced features including approvals',
        defaultApprovalType: '360', // Default to 360 approval
        isActive: true,
        isDefault: false,
        sortOrder: 2,
      },
    });

    console.log(`✅ Basic plan created/updated: ${basicPlan.name} (${basicPlan.id})`);
    console.log(`   Features: ${basicPlan.features.join(', ')}`);
    console.log(`   ✅ Approval Bucket: ENABLED (in features list)`);
    console.log(`   ✅ Default Approval Type: ${basicPlan.defaultApprovalType}`);

    console.log('\n✨ Subscription plans seeded successfully!');
    console.log('📋 Plans created:');
    console.log(`   1. ${freePlan.name} - ₹${freePlan.price}/month (Default, No Approval)`);
    console.log(`   2. ${basicPlan.name} - ₹${basicPlan.price.toLocaleString('en-IN')}/month (With Approval)`);
    console.log('\n💡 Note:');
    console.log('   - Free plan: approval_bucket is DISABLED, default approval: none');
    console.log('   - Basic plan: approval_bucket is ENABLED, default approval: 360');
    console.log('   - Plans are fully editable through the Super Admin UI');
  } catch (error: any) {
    console.error('❌ Failed to seed subscription plans:', error);
    throw error;
  } finally {
    await prisma.$disconnect();
  }
}

seedSubscriptionPlans()
  .then(() => {
    console.log('\n✅ Script completed successfully');
    process.exit(0);
  })
  .catch((error) => {
    console.error('\n💥 Script failed:', error);
    process.exit(1);
  });

