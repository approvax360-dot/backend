/**
 * Delete every Snagger-generated task (denage / verify) and its child rows. Snags themselves,
 * their assignment, approvals and status are untouched; only SnagItem.denageTaskId/verifyTaskId
 * are cleared. Dry run by default.
 *
 *   npx ts-node --transpile-only scripts/deleteSnagTasks.ts           # preview counts
 *   npx ts-node --transpile-only scripts/deleteSnagTasks.ts --apply   # delete
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const APPLY = process.argv.includes('--apply');
const BATCH = 500;

async function main() {
  const tasks = await prisma.task.findMany({
    where: {
      OR: [
        { source: 'snag' },
        { AND: [{ description: { contains: 'Snag ID:' } }, { description: { contains: 'Open Snagger:' } }] },
      ],
    },
    select: { id: true },
  });
  const ids = tasks.map((t) => t.id);
  console.log(JSON.stringify({ mode: APPLY ? 'apply' : 'dry-run', snagTasks: ids.length }));
  if (!APPLY || ids.length === 0) return;

  let deleted = 0;
  for (let i = 0; i < ids.length; i += BATCH) {
    const taskIds = ids.slice(i, i + BATCH);
    const byTask = { taskId: { in: taskIds } };

    const subtaskIds = (
      await prisma.subtask.findMany({ where: { parentTaskId: { in: taskIds } }, select: { id: true } })
    ).map((s) => s.id);
    if (subtaskIds.length) {
      await prisma.subtaskDependency.deleteMany({
        where: { OR: [{ subtaskId: { in: subtaskIds } }, { dependsOnId: { in: subtaskIds } }] },
      });
      await prisma.subtaskChecklistItem.deleteMany({ where: { subtaskId: { in: subtaskIds } } });
      await prisma.subtaskAttachment.deleteMany({ where: { subtaskId: { in: subtaskIds } } });
      await prisma.subtaskActivity.deleteMany({ where: { subtaskId: { in: subtaskIds } } });
      await prisma.subtaskComment.deleteMany({ where: { subtaskId: { in: subtaskIds } } });
      await prisma.subtaskBaselineHistory.deleteMany({ where: { subtaskId: { in: subtaskIds } } });
      await prisma.subtask.deleteMany({ where: { id: { in: subtaskIds } } });
    }

    await prisma.taskNode.deleteMany({ where: byTask });
    await prisma.taskApprover.deleteMany({ where: byTask });
    await prisma.comment.deleteMany({ where: byTask });
    await prisma.attachment.deleteMany({ where: byTask });
    await prisma.checklistItem.deleteMany({ where: byTask });
    await prisma.taskActivity.deleteMany({ where: byTask });
    await prisma.reminderAcknowledgment.deleteMany({ where: byTask });
    await prisma.reminderInstance.deleteMany({ where: byTask });
    await prisma.dueDateChangeRequest.deleteMany({ where: byTask });
    await prisma.snagItem.updateMany({ where: { denageTaskId: { in: taskIds } }, data: { denageTaskId: null } });
    await prisma.snagItem.updateMany({ where: { verifyTaskId: { in: taskIds } }, data: { verifyTaskId: null } });
    await prisma.task.updateMany({ where: { parentTaskId: { in: taskIds } }, data: { parentTaskId: null } });
    const res = await prisma.task.deleteMany({ where: { id: { in: taskIds } } });
    await prisma.notification.deleteMany({ where: { link: { in: taskIds.map((id) => `/tasks/${id}`) } } });

    deleted += res.count;
    console.log(`deleted ${deleted}/${ids.length}`);
  }
  console.log(JSON.stringify({ deletedTasks: deleted }));
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
