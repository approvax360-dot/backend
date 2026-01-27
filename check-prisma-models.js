/**
 * Quick script to check if Prisma client recognizes Momentum models
 */
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function checkModels() {
  try {
    console.log('Checking Prisma client models...\n');
    
    const models = Object.keys(prisma).filter(k => !k.startsWith('$') && !k.startsWith('_'));
    console.log('Available models:', models.join(', '));
    console.log('\nMomentum model check:');
    console.log('  momentumSignal:', typeof prisma.momentumSignal !== 'undefined' ? '✅ Found' : '❌ Not found');
    console.log('  momentumBadge:', typeof prisma.momentumBadge !== 'undefined' ? '✅ Found' : '❌ Not found');
    
    if (typeof prisma.momentumSignal !== 'undefined' && typeof prisma.momentumBadge !== 'undefined') {
      console.log('\n✅ Prisma client recognizes Momentum models!');
      
      // Try to count records
      try {
        const signalCount = await prisma.momentumSignal.count();
        const badgeCount = await prisma.momentumBadge.count();
        console.log(`\nDatabase check:`);
        console.log(`  Signals in database: ${signalCount}`);
        console.log(`  Badges in database: ${badgeCount}`);
        console.log('\n✅ Database tables exist and are accessible!');
      } catch (error) {
        console.log(`\n❌ Database error: ${error.message}`);
        if (error.code === 'P2021') {
          console.log('   Tables may not exist. Run: npx prisma db push');
        }
      }
    } else {
      console.log('\n❌ Prisma client does NOT recognize Momentum models!');
      console.log('   Run: npx prisma generate');
    }
  } catch (error) {
    console.error('Error:', error.message);
  } finally {
    await prisma.$disconnect();
  }
}

checkModels();
