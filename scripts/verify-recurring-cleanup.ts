/**
 * Verification Script: Check if all recurring tasks have been cleaned up
 * 
 * Run with: npx ts-node scripts/verify-recurring-cleanup.ts
 */

import prisma from '../src/database';

async function verifyRecurringCleanup() {
  console.log('🔍 Verifying Recurring Task Cleanup...\n');

  try {
    // Check for tasks with recurrenceType
    const tasksWithRecurrenceType = await prisma.task.count({
      where: {
        recurrenceType: { not: null },
      },
    });

    // Check for tasks with recurrenceRule
    const tasksWithRecurrenceRule = await prisma.task.count({
      where: {
        recurrenceRule: { not: null },
      },
    });

    // Check for tasks with nextRecurrenceDate
    const tasksWithNextRecurrence = await prisma.task.count({
      where: {
        nextRecurrenceDate: { not: null },
      },
    });

    // Check for tasks with parentTaskId (child tasks)
    const tasksWithParent = await prisma.task.count({
      where: {
        parentTaskId: { not: null },
      },
    });

    // Check for tasks with recurrenceActive = true
    const tasksWithRecurrenceActive = await prisma.task.count({
      where: {
        ...({ recurrenceActive: true } as any),
      },
    });

    // Summary
    console.log('📊 Cleanup Verification Results:');
    console.log('─'.repeat(50));
    console.log(`Tasks with recurrenceType:     ${tasksWithRecurrenceType}`);
    console.log(`Tasks with recurrenceRule:     ${tasksWithRecurrenceRule}`);
    console.log(`Tasks with nextRecurrenceDate:  ${tasksWithNextRecurrence}`);
    console.log(`Tasks with parentTaskId:       ${tasksWithParent}`);
    console.log(`Tasks with recurrenceActive:   ${tasksWithRecurrenceActive}`);
    console.log('─'.repeat(50));

    const totalIssues = tasksWithRecurrenceType + tasksWithRecurrenceRule + tasksWithNextRecurrence + tasksWithParent + tasksWithRecurrenceActive;

    if (totalIssues === 0) {
      console.log('✅ SUCCESS: All recurring task data has been cleaned up!');
      console.log('   The system is ready for a fresh start.');
    } else {
      console.log('⚠️  WARNING: Some recurring task data still exists:');
      if (tasksWithRecurrenceType > 0) {
        console.log(`   - ${tasksWithRecurrenceType} tasks still have recurrenceType`);
      }
      if (tasksWithRecurrenceRule > 0) {
        console.log(`   - ${tasksWithRecurrenceRule} tasks still have recurrenceRule`);
      }
      if (tasksWithNextRecurrence > 0) {
        console.log(`   - ${tasksWithNextRecurrence} tasks still have nextRecurrenceDate`);
      }
      if (tasksWithParent > 0) {
        console.log(`   - ${tasksWithParent} tasks still have parentTaskId`);
      }
      if (tasksWithRecurrenceActive > 0) {
        console.log(`   - ${tasksWithRecurrenceActive} tasks still have recurrenceActive = true`);
      }
      console.log('\n   Run the force-stop-all endpoint to clean up remaining data.');
    }

    // Sample tasks if issues found
    if (totalIssues > 0) {
      console.log('\n📋 Sample tasks with remaining recurrence data:');
      const sampleTasks = await prisma.task.findMany({
        where: {
          OR: [
            { recurrenceType: { not: null } },
            { recurrenceRule: { not: null } },
            { nextRecurrenceDate: { not: null } },
            { parentTaskId: { not: null } },
          ],
        },
        select: {
          id: true,
          title: true,
          recurrenceType: true,
          parentTaskId: true,
        },
        take: 5,
      });

      sampleTasks.forEach((task, index) => {
        console.log(`\n   ${index + 1}. ${task.title}`);
        console.log(`      ID: ${task.id}`);
        if (task.recurrenceType) console.log(`      recurrenceType: ${task.recurrenceType}`);
        if (task.parentTaskId) console.log(`      parentTaskId: ${task.parentTaskId}`);
      });
    }

  } catch (error: any) {
    console.error('❌ Error during verification:', error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

// Run the verification
verifyRecurringCleanup()
  .then(() => {
    console.log('\n✅ Verification complete.');
    process.exit(0);
  })
  .catch((error) => {
    console.error('❌ Verification failed:', error);
    process.exit(1);
  });


