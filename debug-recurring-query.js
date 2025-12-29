// Debug script to understand why the query isn't working
require('dotenv').config({ path: '/var/www/backend/.env' });
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function debug() {
  console.log('=== Debugging Recurring Tasks Query ===\n');
  
  // Get all tasks with recurrenceType to see actual values
  const allTasks = await prisma.task.findMany({
    where: { recurrenceType: { not: null } },
    select: {
      id: true,
      title: true,
      recurrenceType: true,
      parentTaskId: true,
    },
    take: 20,
  });
  
  console.log(`Total tasks with recurrenceType: ${allTasks.length}\n`);
  
  // Group by recurrenceType
  const typeCounts = {};
  allTasks.forEach(t => {
    const type = t.recurrenceType || 'null';
    typeCounts[type] = (typeCounts[type] || 0) + 1;
  });
  
  console.log('RecurrenceType distribution:');
  Object.entries(typeCounts).forEach(([type, count]) => {
    console.log(`  "${type}": ${count}`);
  });
  
  // Test different query approaches
  console.log('\n=== Testing Different Query Approaches ===\n');
  
  // Query 1: Using 'in' operator
  const q1 = await prisma.task.findMany({
    where: {
      recurrenceType: { in: ['daily', 'weekly', 'monthly', 'yearly'] },
      parentTaskId: null,
    },
    take: 5,
  });
  console.log(`Query 1 (in: ['daily', 'weekly', 'monthly', 'yearly']): ${q1.length} results`);
  
  // Query 2: Using OR with individual equals
  const q2 = await prisma.task.findMany({
    where: {
      OR: [
        { recurrenceType: 'daily' },
        { recurrenceType: 'weekly' },
        { recurrenceType: 'monthly' },
        { recurrenceType: 'yearly' },
      ],
      parentTaskId: null,
    },
    take: 5,
  });
  console.log(`Query 2 (OR with equals): ${q2.length} results`);
  
  // Query 3: Filter in JavaScript
  const q3 = allTasks.filter(t => 
    ['daily', 'weekly', 'monthly', 'yearly'].includes(t.recurrenceType) &&
    t.parentTaskId === null
  );
  console.log(`Query 3 (JavaScript filter): ${q3.length} results`);
  
  // Query 4: Just check for 'daily' specifically
  const q4 = await prisma.task.findMany({
    where: {
      recurrenceType: 'daily',
      parentTaskId: null,
    },
    take: 5,
  });
  console.log(`Query 4 (recurrenceType: 'daily'): ${q4.length} results`);
  
  // Query 5: Check for 'monthly' specifically
  const q5 = await prisma.task.findMany({
    where: {
      recurrenceType: 'monthly',
      parentTaskId: null,
    },
    take: 5,
  });
  console.log(`Query 5 (recurrenceType: 'monthly'): ${q5.length} results`);
  
  if (q2.length > 0) {
    console.log('\n✅ Query 2 (OR approach) works! Sample results:');
    q2.slice(0, 3).forEach(t => {
      console.log(`  - ${t.title} (${t.recurrenceType})`);
    });
  }
  
  await prisma.$disconnect();
}

debug().catch(console.error);


































