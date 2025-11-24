// Test MongoDB connection
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient({
  log: ['error', 'warn'],
});

async function testConnection() {
  console.log('\n🔍 Testing MongoDB Connection...\n');
  
  // Check if DATABASE_URL is set
  if (!process.env.DATABASE_URL) {
    console.error('❌ ERROR: DATABASE_URL is not set in environment variables');
    console.log('\n💡 Solution: Make sure you have a .env file with DATABASE_URL');
    process.exit(1);
  }
  
  // Mask password in URL for display
  const maskedUrl = process.env.DATABASE_URL.replace(
    /mongodb\+srv:\/\/([^:]+):([^@]+)@/,
    'mongodb+srv://$1:***@'
  );
  console.log('📋 DATABASE_URL:', maskedUrl);
  console.log('📋 NODE_ENV:', process.env.NODE_ENV || 'not set');
  console.log('');
  
  try {
    console.log('⏳ Attempting to connect...');
    
    // Try a simple query - just connect and check database
    await prisma.$connect();
    console.log('✅ SUCCESS! Connected to MongoDB via Prisma');
    
    // Try to count tasks (this is what's failing)
    try {
      const taskCount = await prisma.task.count();
      console.log(`✅ Task count query successful: ${taskCount} tasks`);
    } catch (taskError) {
      console.log('⚠️  Task count query failed (this is the issue):');
      console.error('   Error:', taskError.message);
      if (taskError.message.includes('bad auth')) {
        throw taskError; // Re-throw to show auth error
      }
    }
    
  } catch (error) {
    console.error('❌ FAILED to connect to MongoDB');
    console.error('\n📝 Error Details:');
    console.error('   Type:', error.constructor.name);
    console.error('   Message:', error.message);
    
    if (error.message.includes('bad auth') || error.message.includes('Authentication failed')) {
      console.error('\n🔐 AUTHENTICATION ERROR DETECTED');
      console.error('\n💡 Possible causes:');
      console.error('   1. Wrong username or password in DATABASE_URL');
      console.error('   2. Password contains special characters that need URL encoding');
      console.error('   3. MongoDB user was deleted or password was changed');
      console.error('   4. IP address not whitelisted in MongoDB Atlas');
      console.error('\n🔧 Solutions:');
      console.error('   1. Check your MongoDB Atlas dashboard');
      console.error('   2. Verify the username and password in your .env file');
      console.error('   3. If password has special chars (@, #, %, etc.), URL encode them:');
      console.error('      - @ becomes %40');
      console.error('      - # becomes %23');
      console.error('      - % becomes %25');
      console.error('   4. Whitelist your IP (0.0.0.0/0 for all IPs) in MongoDB Atlas');
    }
    
    process.exit(1);
  } finally {
    await prisma.$disconnect();
    console.log('\n🔌 Disconnected from database');
  }
}

testConnection().catch(console.error);

