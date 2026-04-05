import prisma from '../database';
import { startOfDay, endOfDay, subDays, differenceInHours } from 'date-fns';

/**
 * Compute personal execution snapshots for all users in active organizations.
 * Runs nightly after the org snapshot job.
 */
export async function computePersonalSnapshots(targetDate?: Date): Promise<number> {
  const snapshotDay = targetDate ? startOfDay(targetDate) : startOfDay(subDays(new Date(), 1));
  const dayStart = startOfDay(snapshotDay);
  const dayEnd = endOfDay(snapshotDay);
  const dateStr = dayStart.toISOString().split('T')[0];

  console.log(`[PersonalSnapshot] Computing for ${dateStr}`);

  const users = await prisma.user.findMany({
    where: {
      organization: { status: 'active' },
    },
    select: { id: true },
  });

  let count = 0;

  for (const user of users) {
    try {
      const metrics = await computeUserMetrics(user.id, dayStart, dayEnd);

      await (prisma as any).personalExecutionSnapshot.upsert({
        where: {
          userId_snapshotDate: {
            userId: user.id,
            snapshotDate: dayStart,
          },
        },
        create: {
          userId: user.id,
          snapshotDate: dayStart,
          ...metrics,
        },
        update: metrics,
      });
      count++;
    } catch (err) {
      console.error(`[PersonalSnapshot] Failed for user ${user.id}:`, err);
    }
  }

  console.log(`[PersonalSnapshot] Done — ${count} users for ${dateStr}`);
  return count;
}

async function computeUserMetrics(
  userId: string,
  dayStart: Date,
  dayEnd: Date,
) {
  const userTaskFilter = {
    OR: [{ assigneeId: userId }, { creatorId: userId }],
  };

  const [
    tasksCreated,
    tasksCompleted,
    tasksOpen,
    approvalsGiven,
    signalsGenerated,
  ] = await Promise.all([
    prisma.task.count({
      where: { creatorId: userId, createdAt: { gte: dayStart, lte: dayEnd } },
    }),
    prisma.task.count({
      where: {
        ...userTaskFilter,
        status: { in: ['completed', 'approved'] },
        updatedAt: { gte: dayStart, lte: dayEnd },
      },
    }),
    prisma.task.count({
      where: {
        ...userTaskFilter,
        status: { notIn: ['completed', 'approved', 'rejected'] },
        createdAt: { lte: dayEnd },
      },
    }),
    prisma.taskApprover.count({
      where: {
        approverUserId: userId,
        status: 'approved',
        actionAt: { gte: dayStart, lte: dayEnd },
      },
    }),
    prisma.momentumSignal
      ? prisma.momentumSignal.count({
          where: {
            userId,
            createdAt: { gte: dayStart, lte: dayEnd },
          },
        })
      : Promise.resolve(0),
  ]);

  // Momentum score = weighted signal count for the day
  let momentumScore = 0;
  if (prisma.momentumSignal) {
    const signals = await prisma.momentumSignal.findMany({
      where: { userId, createdAt: { gte: dayStart, lte: dayEnd } },
      select: { weight: true },
    });
    momentumScore = Math.round(signals.reduce((s, sig) => s + (sig.weight || 1), 0));
  }

  // Loop closure: tasks user touched (created or assigned) that reached completion on this day
  const loopsClosed = await prisma.task.count({
    where: {
      ...userTaskFilter,
      status: { in: ['completed', 'approved'] },
      updatedAt: { gte: dayStart, lte: dayEnd },
    },
  });

  // Loops still open: tasks user is involved in that are not resolved
  const loopsOpen = await prisma.task.count({
    where: {
      ...userTaskFilter,
      status: { notIn: ['completed', 'approved', 'rejected'] },
    },
  });

  // Avg response hours: time from task creation/assignment to first status change by user
  // Approximation: for tasks updated today by user, avg hours from creation to update
  let avgResponseHours: number | null = null;
  const touchedTasks = await prisma.task.findMany({
    where: {
      assigneeId: userId,
      updatedAt: { gte: dayStart, lte: dayEnd },
      status: { notIn: ['open'] },
    },
    select: { createdAt: true, updatedAt: true },
    take: 100,
  });

  if (touchedTasks.length > 0) {
    const totalHours = touchedTasks.reduce((sum, t) => {
      return sum + differenceInHours(t.updatedAt, t.createdAt);
    }, 0);
    avgResponseHours = Math.round((totalHours / touchedTasks.length) * 10) / 10;
  }

  return {
    tasksCreated,
    tasksCompleted,
    tasksOpen,
    avgResponseHours,
    momentumScore,
    signalsGenerated,
    approvalsGiven,
    loopsClosed,
    loopsOpen,
  };
}
