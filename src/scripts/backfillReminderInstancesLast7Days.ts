import { PrismaClient } from '@prisma/client';
import { subDays } from 'date-fns';
import { calculateNextReminderDate, parseReminderRule } from '../services/reminderService';

const prisma = new PrismaClient();

type TaskForBackfill = {
  id: string;
  title: string;
  status: string;
  reminderType: string | null;
  reminderFrequency: number | null;
  reminderRule: string | null;
  reminderStartDate: Date | null;
  reminderEndDate: Date | null;
  startDate: Date | null;
  createdAt: Date;
  reminderCount: number | null;
  lastReminderSentAt: Date | null;
  assigneeId: string | null;
};

const MAX_OCCURRENCES_PER_TASK = 5000;

function dayKey(d: Date): string {
  const dt = new Date(d);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function atNoonUtc(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12, 0, 0, 0));
}

async function main() {
  const now = new Date();
  const windowStart = subDays(now, 7);

  console.log(`[Backfill] Starting reminder instance backfill`);
  console.log(`[Backfill] Window: ${windowStart.toISOString()} -> ${now.toISOString()}`);

  const tasks = (await prisma.task.findMany({
    where: {
      AND: [
        { reminderType: { not: null } },
        { reminderType: { not: 'none' } },
      ],
      assigneeId: { not: null },
      status: { not: 'completed' },
    },
    select: {
      id: true,
      title: true,
      status: true,
      reminderType: true,
      reminderFrequency: true,
      reminderRule: true,
      reminderStartDate: true,
      reminderEndDate: true,
      startDate: true,
      createdAt: true,
      reminderCount: true,
      lastReminderSentAt: true,
      assigneeId: true,
    },
  })) as TaskForBackfill[];

  console.log(`[Backfill] Eligible tasks: ${tasks.length}`);

  let totalCreated = 0;
  let totalSkipped = 0;
  let totalErrors = 0;

  for (const task of tasks) {
    try {
      const existingInstances = await (prisma as any).reminderInstance.findMany({
        where: { taskId: task.id },
        select: { id: true, sentAt: true, reminderNumber: true },
        orderBy: { sentAt: 'asc' },
      });

      const existingDayKeys = new Set<string>(
        existingInstances.map((ri: any) => dayKey(new Date(ri.sentAt)))
      );

      const maxExistingReminderNumber = existingInstances.reduce(
        (max: number, ri: any) => Math.max(max, Number(ri.reminderNumber || 0)),
        0
      );

      const reminderRule = parseReminderRule(task.reminderRule || null);
      const freq = task.reminderFrequency || 1;
      const type = task.reminderType || 'none';
      const assigneeId = task.assigneeId!;
      const endDate = task.reminderEndDate ? new Date(task.reminderEndDate) : null;

      const baseStart =
        task.reminderStartDate ||
        task.startDate ||
        task.createdAt ||
        windowStart;

      // Start from either the latest known instance or the configured start baseline.
      const latestSentAt = existingInstances.length
        ? new Date(existingInstances[existingInstances.length - 1].sentAt)
        : null;
      let cursor = latestSentAt || new Date(baseStart);

      // If cursor is after now, nothing to backfill.
      if (cursor > now) {
        continue;
      }

      let reminderNumber = Math.max(task.reminderCount || 0, maxExistingReminderNumber);
      let createdForTask = 0;
      let skippedForTask = 0;
      let iterations = 0;

      // Move forward through occurrences until now.
      while (iterations < MAX_OCCURRENCES_PER_TASK) {
        iterations++;
        const nextDate = calculateNextReminderDate(type, freq, cursor, reminderRule || undefined);
        if (!nextDate || !(nextDate instanceof Date) || Number.isNaN(nextDate.getTime())) {
          break;
        }
        if (nextDate > now) {
          break;
        }
        if (endDate && nextDate > endDate) {
          break;
        }

        const key = dayKey(nextDate);
        if (nextDate >= windowStart) {
          if (existingDayKeys.has(key)) {
            skippedForTask++;
          } else {
            reminderNumber += 1;
            await (prisma as any).reminderInstance.create({
              data: {
                taskId: task.id,
                reminderNumber,
                sentAt: atNoonUtc(nextDate),
                sentToUserId: assigneeId,
                status: 'pending',
              },
            });
            existingDayKeys.add(key);
            createdForTask++;
          }
        }

        cursor = nextDate;
      }

      if (createdForTask > 0) {
        const latestBackfilled = await (prisma as any).reminderInstance.findFirst({
          where: { taskId: task.id },
          orderBy: { sentAt: 'desc' },
          select: { sentAt: true, reminderNumber: true },
        });

        await prisma.task.update({
          where: { id: task.id },
          data: {
            reminderCount: Math.max(reminderNumber, task.reminderCount || 0),
            lastReminderSentAt: latestBackfilled?.sentAt || task.lastReminderSentAt,
            reminderAcknowledgedAt: null,
          },
        });
      }

      totalCreated += createdForTask;
      totalSkipped += skippedForTask;

      if (createdForTask > 0 || skippedForTask > 0) {
        console.log(
          `[Backfill] Task "${task.title}" (${task.id}) -> created=${createdForTask}, skipped=${skippedForTask}`
        );
      }
    } catch (err: any) {
      totalErrors += 1;
      console.error(`[Backfill] Task ${task.id} failed:`, err?.message || err);
    }
  }

  console.log(
    `[Backfill] Completed. tasks=${tasks.length}, created=${totalCreated}, skipped=${totalSkipped}, errors=${totalErrors}`
  );
}

main()
  .catch((err) => {
    console.error('[Backfill] Fatal error:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

