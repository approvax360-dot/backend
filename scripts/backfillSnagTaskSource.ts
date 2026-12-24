/**
 * One-time: tag existing Snagger-generated tasks with `source: 'snag'` so they
 * drop out of task lists/counts. Idempotent — safe to run again.
 *
 *   npx ts-node --transpile-only scripts/backfillSnagTaskSource.ts
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  const res = await prisma.task.updateMany({
    where: {
      description: { contains: 'Snag ID:' },
      OR: [{ source: { isSet: false } }, { source: null }],
    },
    data: { source: 'snag' },
  });
  const tagged = await prisma.task.count({ where: { source: 'snag' } });
  console.log(JSON.stringify({ updated: res.count, totalSnagTasks: tagged }));
}

main().finally(() => prisma.$disconnect());
