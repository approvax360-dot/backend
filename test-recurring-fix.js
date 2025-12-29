// Test script to verify the fix is working
require('dotenv').config({ path: '/var/www/backend/.env' });
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function test() {
  console.log('=== Testing Recurring Tasks Query Fix ===\n');
  
  // Test the exact query from the fixed code
  const result = await prisma.task.findMany({
    where: {
      recurrenceType: { in: ['daily', 'weekly', 'monthly', 'yearly'] },
      parentTaskId: null,
    },
    select: {
      id: true,
      title: true,
      recurrenceType: true,
      nextRecurrenceDate: true,
      status: true,
    },
    take: 10,
  });
  
  console.log(`Found ${result.length} parent recurring tasks with fixed query`);
  
  if (result.length > 0) {
    console.log('\nSample tasks:');
    result.forEach((t, idx) => {
      console.log(`${idx + 1}. ${t.title} (${t.recurrenceType}) - NextDate: ${t.nextRecurrenceDate || 'null'}`);
    });
  } else {
    console.log('⚠️  No tasks found!');
    
    // Debug: Check what recurrenceType values exist
    const allRecurrence = await prisma.task.findMany({
      where: { recurrenceType: { not: null } },
      select: { recurrenceType: true, parentTaskId: true },
      take: 10,
    });
    console.log(`\nBut found ${allRecurrence.length} tasks with any recurrenceType:`);
    allRecurrence.forEach(t => {
      console.log(`  - Type: "${t.recurrenceType}", ParentTaskId: ${t.parentTaskId || 'null'}`);
    });
  }
  
  // Test due tasks
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const dueTasks = await prisma.task.findMany({
    where: {
      recurrenceType: { in: ['daily', 'weekly', 'monthly', 'yearly'] },
      parentTaskId: null,
      nextRecurrenceDate: { lte: now },
      status: { not: 'rejected' },
    },
    select: {
      id: true,
      title: true,
      recurrenceType: true,
      nextRecurrenceDate: true,
      status: true,
    },
    take: 10,
  });
  
  console.log(`\nFound ${dueTasks.length} tasks due for recurrence`);
  if (dueTasks.length > 0) {
    dueTasks.forEach((t, idx) => {
      console.log(`${idx + 1}. ${t.title} (${t.recurrenceType}) - Due: ${t.nextRecurrenceDate}`);
    });
  }
  
  await prisma.$disconnect();
}

test().catch(console.error);


































