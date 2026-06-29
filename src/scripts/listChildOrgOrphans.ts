/**
 * List child rows still missing organizationId after backfill (parent-null cases).
 *
 * Usage:
 *   ts-node src/scripts/listChildOrgOrphans.ts
 *   ts-node src/scripts/listChildOrgOrphans.ts --json
 *   ts-node src/scripts/listChildOrgOrphans.ts --model TaskActivity
 */
import { PrismaClient } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import { fetchTaskOrgsByIds, isLegacyObjectId } from '../utils/childOrgBackfill';
import { childNeedsOrgBackfillWhere, fetchChildRowsNeedingOrgBackfill } from '../utils/taskOrgFilters';

const prisma = new PrismaClient({ log: ['error'] });
const args = process.argv.slice(2);
const WRITE_JSON = args.includes('--json');
const MODEL_FILTER = (() => {
  const i = args.indexOf('--model');
  if (i >= 0 && args[i + 1]) return args[i + 1].toLowerCase();
  return null;
})();
const REPORT_DIR = path.resolve(__dirname, '../../reports');

const CHILD_MODELS: Array<{ delegate: string; label: string }> = [
  { delegate: 'comment', label: 'Comment' },
  { delegate: 'taskActivity', label: 'TaskActivity' },
  { delegate: 'taskApprover', label: 'TaskApprover' },
  { delegate: 'attachment', label: 'Attachment' },
  { delegate: 'checklistItem', label: 'ChecklistItem' },
  { delegate: 'reminderInstance', label: 'ReminderInstance' },
  { delegate: 'reminderAcknowledgment', label: 'ReminderAcknowledgment' },
];

export type ChildOrphanReason =
  | 'no-task-id'
  | 'parent-not-found'
  | 'parent-no-org'
  | 'unknown';

export interface ChildOrphanRow {
  model: string;
  id: string;
  taskId: string | null;
  reason: ChildOrphanReason;
  parentOrganizationId: string | null;
  parentTitle: string | null;
  suggestedAction: string;
}

async function resolveParentTitle(taskId: string, org: string | null): Promise<string | null> {
  if (!isLegacyObjectId(taskId)) {
    const t = await prisma.task.findUnique({
      where: { id: taskId },
      select: { title: true },
    });
    return t?.title ?? null;
  }
  if (org === null) return null;
  const result: any = await prisma.$runCommandRaw({
    find: 'tasks',
    filter: { _id: { $oid: taskId } },
    projection: { title: 1 },
    limit: 1,
  });
  const doc = result?.cursor?.firstBatch?.[0];
  return doc?.title ?? null;
}

async function classifyModel(delegate: string, label: string): Promise<ChildOrphanRow[]> {
  const d = (prisma as any)[delegate];
  try {
    await d.findFirst({ select: { id: true, organizationId: true } });
  } catch {
    return [];
  }

  const rows = await fetchChildRowsNeedingOrgBackfill(d, { batchSize: 500 });
  if (rows.length === 0) return [];

  const taskIds = [...new Set(rows.map((r) => r.taskId).filter(Boolean))] as string[];
  const orgByTask = await fetchTaskOrgsByIds(prisma, taskIds);

  const out: ChildOrphanRow[] = [];
  for (const r of rows) {
    if (!r.taskId) {
      out.push({
        model: label,
        id: r.id,
        taskId: null,
        reason: 'no-task-id',
        parentOrganizationId: null,
        parentTitle: null,
        suggestedAction: 'Delete orphan child row or fix taskId in DB',
      });
      continue;
    }

    if (!orgByTask.has(r.taskId)) {
      const reason: ChildOrphanReason = 'parent-not-found';
      out.push({
        model: label,
        id: r.id,
        taskId: r.taskId,
        reason,
        parentOrganizationId: null,
        parentTitle: null,
        suggestedAction: 'Parent task deleted — delete this child row or restore parent task',
      });
      continue;
    }

    const org = orgByTask.get(r.taskId) ?? null;
    if (org === null) {
      const title = await resolveParentTitle(r.taskId, null);
      out.push({
        model: label,
        id: r.id,
        taskId: r.taskId,
        reason: 'parent-no-org',
        parentOrganizationId: null,
        parentTitle: title,
        suggestedAction: 'Run resolve:task-org on parent task first, then re-run backfill:child-org',
      });
      continue;
    }

    // Parent has org but child still null — backfill should have caught this; retry backfill.
    const title = await resolveParentTitle(r.taskId, org);
    out.push({
      model: label,
      id: r.id,
      taskId: r.taskId,
      reason: 'unknown',
      parentOrganizationId: org,
      parentTitle: title,
      suggestedAction: 'Re-run backfill:child-org for this model (parent has org)',
    });
  }
  return out;
}

async function main(): Promise<void> {
  console.log('='.repeat(70));
  console.log('Track B — child rows still missing organizationId (read-only)');
  console.log('='.repeat(70));

  const models = MODEL_FILTER
    ? CHILD_MODELS.filter((m) => m.delegate === MODEL_FILTER || m.label.toLowerCase() === MODEL_FILTER)
    : CHILD_MODELS;

  const all: ChildOrphanRow[] = [];
  for (const { delegate, label } of models) {
    const rows = await classifyModel(delegate, label);
    if (rows.length > 0) console.log(`\n${label}: ${rows.length} row(s)`);
    all.push(...rows);
  }

  if (all.length === 0) {
    console.log('\nNo child rows missing organizationId — child backfill complete.');
    return;
  }

  const byReason: Record<string, number> = {};
  for (const r of all) byReason[r.reason] = (byReason[r.reason] ?? 0) + 1;

  console.log('\nSummary by reason:');
  console.table(byReason);

  console.log('\nDetail:');
  console.table(
    all.map((r) => ({
      model: r.model,
      id: r.id.slice(0, 12) + '…',
      taskId: r.taskId ? r.taskId.slice(0, 12) + '…' : null,
      reason: r.reason,
      parentOrg: r.parentOrganizationId ? r.parentOrganizationId.slice(0, 8) + '…' : null,
      parentTitle: r.parentTitle ? r.parentTitle.slice(0, 40) : null,
      action: r.suggestedAction,
    })),
  );

  if (WRITE_JSON) {
    if (!fs.existsSync(REPORT_DIR)) fs.mkdirSync(REPORT_DIR, { recursive: true });
    const file = path.join(REPORT_DIR, `child-org-orphans.${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, JSON.stringify({ total: all.length, byReason, rows: all }, null, 2));
    console.log(`\nFull report (all ids): ${file}`);
  } else {
    console.log('\nTip: re-run with --json for a file with full ids.');
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
