/**
 * Removes "[load-test] ..." tasks left behind by an interrupted Postman run.
 * Only tasks created by load-test accounts AND titled with the prefix are touched.
 *
 *   npx ts-node --transpile-only loadtest/cleanupLoadTest.ts            # leftover test tasks only
 *   npx ts-node --transpile-only loadtest/cleanupLoadTest.ts --users    # also delete the accounts
 *
 * Accounts deleted with --users are re-created on the next backend start while
 * LOADTEST_USERS_ENABLED=true.
 */

import prisma from '../src/database';
import { LOADTEST_EMAIL_DOMAIN, LOADTEST_TASK_PREFIX } from '../src/services/loadTestUsers';

async function step(label: string, fn: () => Promise<{ count: number }>): Promise<void> {
  try {
    const r = await fn();
    console.log(`  ${label}: ${r.count}`);
  } catch (err) {
    console.warn(`  ${label}: skipped (${(err as Error).message.split('\n')[0]})`);
  }
}

async function main(): Promise<void> {
  const users = await prisma.user.findMany({
    where: { email: { endsWith: `@${LOADTEST_EMAIL_DOMAIN}` } },
    select: { id: true },
  });
  const userIds = users.map((u) => u.id);
  if (!userIds.length) {
    console.log('No load-test accounts found.');
    return;
  }

  const tasks = await prisma.task.findMany({
    where: { creatorId: { in: userIds }, title: { startsWith: LOADTEST_TASK_PREFIX } },
    select: { id: true },
  });
  const taskIds = tasks.map((t) => t.id);
  console.log(`Load-test tasks to remove: ${taskIds.length}`);

  if (taskIds.length) {
    await step('task approvers', () => prisma.taskApprover.deleteMany({ where: { taskId: { in: taskIds } } }));
    await step('comments', () => prisma.comment.deleteMany({ where: { taskId: { in: taskIds } } }));
    await step('task activities', () => prisma.taskActivity.deleteMany({ where: { taskId: { in: taskIds } } }));
    await step('tasks', () => prisma.task.deleteMany({ where: { id: { in: taskIds } } }));
  }

  if (process.argv.includes('--users')) {
    await step('notifications', () => prisma.notification.deleteMany({ where: { userId: { in: userIds } } }));
    await step('users', () => prisma.user.deleteMany({ where: { id: { in: userIds } } }));
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
