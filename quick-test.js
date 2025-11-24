// Quick test after updating password
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function quickTest() {
  try {
    await prisma.$connect();
    const count = await prisma.task.count();
    console.log('✅ SUCCESS! Connection works. Task count:', count);
    await prisma.$disconnect();
  } catch (error) {
    if (error.message.includes('bad auth')) {
      console.log('❌ Still failing - password is still incorrect.');
      console.log('   Make sure you updated the password in backend/.env');
      console.log('   The password should be exactly 10 characters (no encoding)');
    } else {
      console.error('Error:', error.message);
    }
    await prisma.$disconnect();
    process.exit(1);
  }
}

quickTest();

