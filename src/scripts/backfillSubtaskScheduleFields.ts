import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function backfillSubtaskScheduleFields() {
  console.log('Starting subtask schedule backfill...');

  const subtasks = await prisma.subtask.findMany({
    select: {
      id: true,
      startDate: true,
      dueDate: true,
      baselineStartDate: true,
      baselineDueDate: true,
      forecastStartDate: true,
      forecastDueDate: true,
    },
  });

  let updated = 0;
  for (const s of subtasks) {
    const data: Record<string, Date | null> = {};

    if (s.baselineStartDate === null && s.startDate !== null) {
      data.baselineStartDate = s.startDate;
    }
    if (s.baselineDueDate === null && s.dueDate !== null) {
      data.baselineDueDate = s.dueDate;
    }
    if (s.forecastStartDate === null && s.startDate !== null) {
      data.forecastStartDate = s.startDate;
    }
    if (s.forecastDueDate === null && s.dueDate !== null) {
      data.forecastDueDate = s.dueDate;
    }

    if (Object.keys(data).length > 0) {
      await prisma.subtask.update({
        where: { id: s.id },
        data,
      });
      updated++;
      if (updated % 100 === 0) {
        console.log(`Updated ${updated} subtasks...`);
      }
    }
  }

  console.log(`Backfill complete. Updated ${updated} subtasks.`);
}

backfillSubtaskScheduleFields()
  .catch((error) => {
    console.error('Backfill failed:', error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

