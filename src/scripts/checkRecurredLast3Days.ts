import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * One-off script: list tasks that recurred (new instances created) in the last 3 days.
 * Recurred = child tasks (parentTaskId set) with createdAt in the window.
 *
 * Usage (from Backend folder): npx ts-node src/scripts/checkRecurredLast3Days.ts
 */
async function main() {
  const since = new Date(Date.now() - THREE_DAYS_MS);

  const recurredInstances = await prisma.task.findMany({
    where: {
      parentTaskId: { not: null },
      createdAt: { gte: since },
    },
    select: {
      id: true,
      title: true,
      createdAt: true,
      startDate: true,
      dueDate: true,
      status: true,
      parentTaskId: true,
      parentTask: {
        select: {
          id: true,
          title: true,
          recurrenceType: true,
          nextRecurrenceDate: true,
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });

  console.log(`\nTasks that recurred (new instances) in last 3 days: ${recurredInstances.length}\n`);
  console.log(JSON.stringify(recurredInstances, null, 2));
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
