import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

/**
 * Script to sync task departments with their assignees' current departments
 * 
 * This fixes the issue where tasks still show old departments after users
 * were moved to new departments before the fix was implemented.
 * 
 * Only updates tasks where:
 * - Has an assigneeId (user assigned)
 * - assigneeType is NOT 'department' (excludes department-assigned tasks)
 * - task's departmentId doesn't match assignee's current departmentId
 * 
 * Usage: npx ts-node src/scripts/syncTaskDepartments.ts
 */
async function syncTaskDepartments() {
  try {
    console.log('🔄 Starting task department synchronization...\n');

    // Find all tasks with assignees (we'll filter out department-assigned ones after)
    console.log('1. Finding tasks with assignees...');
    const allTasksWithAssignees = await prisma.task.findMany({
      where: {
        assigneeId: { not: null },
      },
      select: {
        id: true,
        title: true,
        departmentId: true,
        assigneeId: true,
        assigneeType: true,
        assignee: {
          select: {
            id: true,
            name: true,
            email: true,
            departmentId: true,
          },
        },
      },
    });

    console.log(`   Found ${allTasksWithAssignees.length} tasks with assignees\n`);

    // Filter out tasks explicitly assigned to departments (keep null, 'user', or any other value)
    const tasksWithUserAssignees = allTasksWithAssignees.filter(task => 
      task.assigneeType !== 'department'
    );

    console.log(`   After filtering department-assigned tasks: ${tasksWithUserAssignees.length} tasks\n`);

    // Find tasks where department doesn't match assignee's current department
    const tasksToFix = tasksWithUserAssignees.filter(task => {
      if (!task.assignee) return false;
      
      const taskDeptId = task.departmentId || null;
      const assigneeDeptId = task.assignee.departmentId || null;
      
      // Task needs fixing if departmentIds don't match
      return taskDeptId !== assigneeDeptId;
    });

    console.log(`2. Found ${tasksToFix.length} tasks with mismatched departments\n`);

    if (tasksToFix.length === 0) {
      console.log('✅ All tasks are already in sync!\n');
      return;
    }

    // Show breakdown by assigneeType for debugging
    const byAssigneeType = new Map<string, number>();
    tasksToFix.forEach(task => {
      const type = task.assigneeType || 'null';
      byAssigneeType.set(type, (byAssigneeType.get(type) || 0) + 1);
    });
    console.log(`   Breakdown by assigneeType:`);
    for (const [type, count] of byAssigneeType.entries()) {
      console.log(`     ${type}: ${count} task(s)`);
    }
    console.log('');

    // Group by assignee for better reporting
    const byAssignee = new Map<string, number>();
    tasksToFix.forEach(task => {
      if (task.assigneeId) {
        const count = byAssignee.get(task.assigneeId) || 0;
        byAssignee.set(task.assigneeId, count + 1);
      }
    });

    console.log(`   Affected users: ${byAssignee.size}`);
    console.log(`   Tasks to update: ${tasksToFix.length}\n`);

    // Update tasks in batches
    let fixedCount = 0;
    let errorCount = 0;

    for (const task of tasksToFix) {
      if (!task.assignee || !task.assigneeId) continue;

      try {
        await prisma.task.update({
          where: { id: task.id },
          data: {
            departmentId: task.assignee.departmentId || null,
          },
        });

        fixedCount++;

        if (fixedCount % 10 === 0) {
          console.log(`   Updated ${fixedCount}/${tasksToFix.length} tasks...`);
        }
      } catch (error: any) {
        errorCount++;
        console.error(`   ❌ Error updating task ${task.id} (${task.title}):`, error.message);
      }
    }

    console.log(`\n✅ Synchronization completed!`);
    console.log(`   ✅ Fixed: ${fixedCount} tasks`);
    if (errorCount > 0) {
      console.log(`   ❌ Errors: ${errorCount} tasks`);
    }

    // Show summary by user
    if (fixedCount > 0) {
      console.log(`\n📊 Summary by user:`);
      for (const [userId, count] of byAssignee.entries()) {
        const task = tasksToFix.find(t => t.assigneeId === userId);
        if (task?.assignee) {
          console.log(`   ${task.assignee.name} (${task.assignee.email}): ${count} task(s) updated`);
        }
      }
    }

  } catch (error) {
    console.error('❌ Error during synchronization:', error);
    throw error;
  } finally {
    await prisma.$disconnect();
  }
}

syncTaskDepartments()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });

