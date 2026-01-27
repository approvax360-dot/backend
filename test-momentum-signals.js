/**
 * Test script to verify Momentum OS signal recording
 * 
 * Usage:
 *   node test-momentum-signals.js [userId]
 * 
 * This script will:
 * 1. Check if Prisma client recognizes Momentum models
 * 2. Test recording a signal
 * 3. Verify the signal was recorded
 * 4. Display diagnostic information
 */

require('dotenv').config();
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function testMomentumSignals() {
  console.log('🔍 Momentum OS Signal Recording Test\n');
  console.log('=' .repeat(60));

  try {
    // Step 1: Check Prisma client recognition
    console.log('\n1️⃣ Checking Prisma client recognition...');
    const hasMomentumSignal = typeof prisma.momentumSignal !== 'undefined';
    const hasMomentumBadge = typeof prisma.momentumBadge !== 'undefined';
    
    console.log(`   momentumSignal: ${hasMomentumSignal ? '✅ Found' : '❌ Not found'}`);
    console.log(`   momentumBadge: ${hasMomentumBadge ? '✅ Found' : '❌ Not found'}`);

    if (!hasMomentumSignal || !hasMomentumBadge) {
      console.log('\n⚠️  Prisma client does not recognize Momentum models!');
      console.log('   Run: npx prisma generate');
      process.exit(1);
    }

    // Step 2: Check database table existence
    console.log('\n2️⃣ Checking database tables...');
    try {
      const signalCount = await prisma.momentumSignal.count();
      const badgeCount = await prisma.momentumBadge.count();
      console.log(`   momentum_signals table: ✅ Exists (${signalCount} records)`);
      console.log(`   momentum_badges table: ✅ Exists (${badgeCount} records)`);
    } catch (error) {
      console.log(`   ❌ Error accessing tables: ${error.message}`);
      if (error.code === 'P2021' || error.message?.includes('does not exist')) {
        console.log('\n⚠️  Tables do not exist in database!');
        console.log('   Run: npx prisma db push');
        process.exit(1);
      }
      throw error;
    }

    // Step 3: Get a test user
    console.log('\n3️⃣ Finding test user...');
    const userId = process.argv[2];
    let testUser;

    if (userId) {
      testUser = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, email: true },
      });
    } else {
      // Get first active user
      testUser = await prisma.user.findFirst({
        where: { active: true },
        select: { id: true, name: true, email: true },
      });
    }

    if (!testUser) {
      console.log('   ❌ No user found. Please provide a userId as argument.');
      console.log('   Usage: node test-momentum-signals.js <userId>');
      process.exit(1);
    }

    console.log(`   ✅ Using user: ${testUser.name} (${testUser.email})`);

    // Step 4: Check existing signals
    console.log('\n4️⃣ Checking existing signals...');
    const existingSignals = await prisma.momentumSignal.findMany({
      where: { userId: testUser.id },
      orderBy: { createdAt: 'desc' },
      take: 5,
    });

    const totalSignals = await prisma.momentumSignal.count({
      where: { userId: testUser.id },
    });

    console.log(`   Total signals for user: ${totalSignals}`);
    if (existingSignals.length > 0) {
      console.log(`   Recent signals:`);
      existingSignals.forEach((signal, i) => {
        console.log(`     ${i + 1}. ${signal.signalType} (${signal.createdAt.toISOString()})`);
      });
    } else {
      console.log('   No signals found for this user yet.');
    }

    // Step 5: Test recording a signal
    console.log('\n5️⃣ Testing signal recording...');
    const testSignal = {
      userId: testUser.id,
      organizationId: null,
      signalType: 'task_created',
      weight: 1,
      sourceType: 'test',
      sourceId: 'test-script-' + Date.now(),
      metadata: JSON.stringify({ test: true, timestamp: new Date().toISOString() }),
    };

    try {
      const createdSignal = await prisma.momentumSignal.create({
        data: testSignal,
      });
      console.log(`   ✅ Signal recorded successfully!`);
      console.log(`      Signal ID: ${createdSignal.id}`);
      console.log(`      Type: ${createdSignal.signalType}`);
      console.log(`      Created: ${createdSignal.createdAt.toISOString()}`);

      // Step 6: Verify the signal was recorded
      console.log('\n6️⃣ Verifying signal was recorded...');
      const verifySignal = await prisma.momentumSignal.findUnique({
        where: { id: createdSignal.id },
      });

      if (verifySignal) {
        console.log('   ✅ Signal verification successful!');
        console.log(`      Retrieved signal matches: ${verifySignal.signalType === testSignal.signalType}`);
      } else {
        console.log('   ❌ Signal not found after creation!');
      }

      // Step 7: Clean up test signal (optional)
      console.log('\n7️⃣ Cleaning up test signal...');
      await prisma.momentumSignal.delete({
        where: { id: createdSignal.id },
      });
      console.log('   ✅ Test signal deleted');

    } catch (error) {
      console.log(`   ❌ Failed to record signal: ${error.message}`);
      if (error.code) {
        console.log(`      Error code: ${error.code}`);
      }
      throw error;
    }

    // Step 8: Test badge evaluation
    console.log('\n8️⃣ Testing badge system...');
    const userBadges = await prisma.momentumBadge.findMany({
      where: { userId: testUser.id },
      orderBy: { earnedAt: 'desc' },
    });

    console.log(`   Total badges: ${userBadges.length}`);
    if (userBadges.length > 0) {
      console.log('   Badges:');
      userBadges.forEach((badge, i) => {
        console.log(`     ${i + 1}. ${badge.badgeName} (${badge.badgeKey}) - ${badge.earnedAt.toISOString()}`);
      });
    } else {
      console.log('   No badges earned yet.');
    }

    // Summary
    console.log('\n' + '='.repeat(60));
    console.log('✅ All tests passed! Momentum OS is working correctly.');
    console.log('\n📊 Summary:');
    console.log(`   - Prisma client: ✅ Recognizes models`);
    console.log(`   - Database tables: ✅ Exist`);
    console.log(`   - Signal recording: ✅ Working`);
    console.log(`   - Badge system: ✅ Accessible`);
    console.log(`   - User signals: ${totalSignals} total`);
    console.log(`   - User badges: ${userBadges.length} total`);

  } catch (error) {
    console.error('\n❌ Test failed:', error.message);
    if (error.code) {
      console.error(`   Error code: ${error.code}`);
    }
    if (process.env.NODE_ENV === 'development') {
      console.error('\nStack trace:');
      console.error(error.stack);
    }
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

// Run the test
testMomentumSignals().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
