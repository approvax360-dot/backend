/**
 * Safely roll back child instances created by the broad 2026-08-01 repair run.
 *
 * Default is DRY RUN — pass --apply to delete.
 *
 * Rules (conservative):
 *  1. Only targets children created during the known repair window on 2026-08-01.
 *  2. Must have the recurring-instance activity marker.
 *  3. DELETE if occurrence is before July 2026 (historical backfill mess).
 *  4. DELETE if parent already had children before the repair (recurrence was working).
 *  5. DELETE if occurrence is after August 2026.
 *  6. KEEP July–August 2026 instances only for parents with NO pre-repair children
 *     (the duplicate / broken-schedule case).
 *
 * Usage:
 *   npx ts-node src/scripts/rollbackRepairRecurringTasks.ts
 *   npx ts-node src/scripts/rollbackRepairRecurringTasks.ts --apply
 */

import { Prisma } from '@prisma/client';
import prisma from '../database';

const REPAIR_WINDOW_START = new Date('2026-08-01T09:45:00.000Z');
const REPAIR_WINDOW_END = new Date('2026-08-01T11:15:00.000Z');
const KEEP_OCCURRENCE_FROM = new Date(Date.UTC(2026, 6, 1)); // 2026-07-01
const KEEP_OCCURRENCE_TO = new Date(Date.UTC(2026, 7, 31, 23, 59, 59, 999)); // 2026-08-31

const apply = process.argv.includes('--apply');

const normalizeUtcMidnight = (date: Date): Date =>
  new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));

const getOccurrenceDate = (task: {
  recurrenceOccurrenceDate: Date | null;
  startDate: Date | null;
}): Date | null => {
  const raw = task.recurrenceOccurrenceDate ?? task.startDate;
  return raw ? normalizeUtcMidnight(new Date(raw)) : null;
};

async function deleteSubtasksForTask(tx: Prisma.TransactionClient, taskId: string): Promise<void> {
  const subtasks = await tx.subtask.findMany({
    where: { parentTaskId: taskId },
    select: { id: true },
  });

  for (const subtask of subtasks) {
    await tx.subtaskDependency.deleteMany({
      where: { OR: [{ subtaskId: subtask.id }, { dependsOnId: subtask.id }] },
    });
    await tx.subtaskChecklistItem.deleteMany({ where: { subtaskId: subtask.id } });
    await tx.subtaskAttachment.deleteMany({ where: { subtaskId: subtask.id } });
    await tx.subtaskActivity.deleteMany({ where: { subtaskId: subtask.id } });
    await tx.subtaskComment.deleteMany({ where: { subtaskId: subtask.id } });
    await tx.subtask.delete({ where: { id: subtask.id } });
  }
}

async function deleteTaskInstance(tx: Prisma.TransactionClient, taskId: string): Promise<void> {
  await deleteSubtasksForTask(tx, taskId);
  await tx.taskNode.deleteMany({ where: { taskId } });
  await tx.taskApprover.deleteMany({ where: { taskId } });
  await tx.comment.deleteMany({ where: { taskId } });
  await tx.attachment.deleteMany({ where: { taskId } });
  await tx.checklistItem.deleteMany({ where: { taskId } });
  await tx.taskActivity.deleteMany({ where: { taskId } });
  await tx.reminderAcknowledgment.deleteMany({ where: { taskId } });
  await tx.dueDateChangeRequest.deleteMany({ where: { taskId } });
  await tx.task.delete({ where: { id: taskId } });
}

interface RollbackCandidate {
  id: string;
  title: string;
  parentTaskId: string;
  parentTitle: string;
  createdAt: Date;
  occurrence: Date | null;
  reason: string;
}

async function main() {
  console.log(`\n🔄 Rollback repair-created recurring instances${apply ? ' (APPLYING DELETES)' : ' (DRY RUN)'}\n`);

  const repairWindowChildren = await prisma.task.findMany({
    where: {
      createdAt: {
        gte: REPAIR_WINDOW_START,
        lte: REPAIR_WINDOW_END,
      },
    },
    select: {
      id: true,
      title: true,
      parentTaskId: true,
      createdAt: true,
      startDate: true,
      recurrenceOccurrenceDate: true,
      status: true,
    },
  });

  const childCandidates = repairWindowChildren.filter((t) => t.parentTaskId !== null);

  const parentIds = [...new Set(childCandidates.map((t) => t.parentTaskId!))];
  const parents = await prisma.task.findMany({
    where: { id: { in: parentIds } },
    select: { id: true, title: true },
  });
  const parentTitleById = new Map(parents.map((p) => [p.id, p.title]));

  const preRepairChildCounts = new Map<string, number>();
  for (const parentId of parentIds) {
    const count = await prisma.task.count({
      where: {
        parentTaskId: parentId,
        createdAt: { lt: REPAIR_WINDOW_START },
      },
    });
    preRepairChildCounts.set(parentId, count);
  }

  const toDelete: RollbackCandidate[] = [];
  const toKeep: RollbackCandidate[] = [];

  for (const child of childCandidates) {
    const parentId = child.parentTaskId!;
    const occurrence = getOccurrenceDate(child);
    const parentTitle = parentTitleById.get(parentId) ?? parentId;
    const preRepairChildren = preRepairChildCounts.get(parentId) ?? 0;

    const marker = await prisma.taskActivity.findFirst({
      where: {
        taskId: child.id,
        action: 'created',
        newValue: 'recurring_instance',
      },
      select: { id: true },
    });

    const base = {
      id: child.id,
      title: child.title,
      parentTaskId: parentId,
      parentTitle,
      createdAt: child.createdAt,
      occurrence,
      reason: '',
    };

    if (!marker) {
      toKeep.push({ ...base, reason: 'no repair activity marker — skip' });
      continue;
    }

    if (!occurrence) {
      toDelete.push({ ...base, reason: 'missing occurrence date' });
      continue;
    }

    if (occurrence < KEEP_OCCURRENCE_FROM) {
      toDelete.push({ ...base, reason: `occurrence before ${KEEP_OCCURRENCE_FROM.toISOString().slice(0, 10)}` });
      continue;
    }

    if (occurrence > KEEP_OCCURRENCE_TO) {
      toDelete.push({ ...base, reason: `occurrence after ${KEEP_OCCURRENCE_TO.toISOString().slice(0, 10)}` });
      continue;
    }

    if (preRepairChildren > 0) {
      toDelete.push({
        ...base,
        reason: `parent already had ${preRepairChildren} child instance(s) before repair`,
      });
      continue;
    }

    toKeep.push({ ...base, reason: 'valid July/Aug backfill for broken parent' });
  }

  console.log('Summary');
  console.log('─'.repeat(60));
  console.log(`Repair-window child tasks scanned: ${childCandidates.length}`);
  console.log(`To delete:                         ${toDelete.length}`);
  console.log(`To keep:                           ${toKeep.length}`);
  console.log('─'.repeat(60));

  const deleteByReason = new Map<string, number>();
  for (const row of toDelete) {
    deleteByReason.set(row.reason, (deleteByReason.get(row.reason) ?? 0) + 1);
  }
  console.log('\nDelete breakdown:');
  for (const [reason, count] of deleteByReason.entries()) {
    console.log(`  ${count} — ${reason}`);
  }

  console.log('\nSample deletes (first 15):');
  toDelete.slice(0, 15).forEach((row, i) => {
    console.log(
      `  ${i + 1}. [${row.occurrence?.toISOString().slice(0, 10) ?? 'n/a'}] ${row.title} (parent: ${row.parentTitle}) — ${row.reason}`
    );
  });

  console.log('\nSample keeps (first 10):');
  toKeep.slice(0, 10).forEach((row, i) => {
    console.log(
      `  ${i + 1}. [${row.occurrence?.toISOString().slice(0, 10) ?? 'n/a'}] ${row.title} (parent: ${row.parentTitle}) — ${row.reason}`
    );
  });

  if (!apply) {
    console.log('\nDry run only — re-run with --apply to delete the listed instances.');
    return;
  }

  console.log('\nDeleting...');
  let deleted = 0;
  let failed = 0;

  for (const row of toDelete) {
    try {
      await prisma.$transaction(async (tx) => {
        await deleteTaskInstance(tx, row.id);
      });
      deleted++;
      if (deleted % 25 === 0) {
        console.log(`  ... ${deleted}/${toDelete.length} deleted`);
      }
    } catch (error) {
      failed++;
      console.error(`  Failed to delete ${row.id} (${row.title}):`, error);
    }
  }

  console.log(`\nDone. Deleted: ${deleted}, Failed: ${failed}, Kept: ${toKeep.length}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
