/**
 * Track B — Phase B1.5 / B3 (children): Backfill organizationId on task-child rows.
 *
 * The dual-write extension (database.ts) stamps org on NEW child rows, but
 * historical rows are null. A child's tenant is unambiguous: it equals its
 * parent Task's organizationId. So this is a pure inheritance backfill — no
 * derivation, no conflicts. If the parent task is itself unresolved (null org —
 * i.e. a conflict/orphan held for manual review), the child is left null too,
 * so children never get an org their parent doesn't have.
 *
 * Run this AFTER `prisma db push` (the child columns must exist) and ideally
 * after the Task backfill, so parents already carry their org.
 *
 * Models: comment, taskActivity, taskApprover, attachment, checklistItem,
 *         reminderInstance, reminderAcknowledgment.
 *
 * Usage:
 *   ts-node src/scripts/backfillChildOrganizationId.ts            # dry run
 *   ts-node src/scripts/backfillChildOrganizationId.ts --execute
 *   ts-node src/scripts/backfillChildOrganizationId.ts --execute --batch 1000
 *   ts-node src/scripts/backfillChildOrganizationId.ts --execute --model TaskActivity
 *
 * Safe to re-run after interruption — only rows still missing organizationId are processed.
 */
import { PrismaClient } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import { assignChildOrganizationIdsBatch, fetchTaskOrgsByIds, withDbRetry } from '../utils/childOrgBackfill';
import { fetchChildRowsNeedingOrgBackfill } from '../utils/taskOrgFilters';

const prisma = new PrismaClient({ log: ['error'] });
const args = process.argv.slice(2);
const EXECUTE = args.includes('--execute');
const BATCH_SIZE = (() => {
  const i = args.indexOf('--batch');
  if (i >= 0 && args[i + 1]) {
    const n = parseInt(args[i + 1], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 500;
})();

const MODEL_FILTER = (() => {
  const i = args.indexOf('--model');
  if (i >= 0 && args[i + 1]) return args[i + 1].toLowerCase();
  return null;
})();

const REPORT_DIR = path.resolve(__dirname, '../../reports');
const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-');

const CHILD_MODELS: Array<{ delegate: string; label: string; collection: string }> = [
  { delegate: 'comment', label: 'Comment', collection: 'comments' },
  { delegate: 'taskActivity', label: 'TaskActivity', collection: 'task_activities' },
  { delegate: 'taskApprover', label: 'TaskApprover', collection: 'task_approvers' },
  { delegate: 'attachment', label: 'Attachment', collection: 'attachments' },
  { delegate: 'checklistItem', label: 'ChecklistItem', collection: 'checklist_items' },
  { delegate: 'reminderInstance', label: 'ReminderInstance', collection: 'reminder_instances' },
  { delegate: 'reminderAcknowledgment', label: 'ReminderAcknowledgment', collection: 'reminder_acknowledgments' },
];

interface ModelResult {
  model: string;
  scanned: number;
  updated: number;
  parentNull: number;
  skippedNoColumn?: boolean;
}

async function backfillModel(
  delegate: string,
  label: string,
  collection: string,
): Promise<ModelResult> {
  const d = (prisma as any)[delegate];

  // Confirm the column exists (db push done); otherwise skip loudly.
  try {
    await d.findFirst({ select: { id: true, organizationId: true } });
  } catch {
    console.log(`  [SKIP] ${label} — organizationId column not present (run prisma db push first).`);
    return { model: label, scanned: 0, updated: 0, parentNull: 0, skippedNoColumn: true };
  }

  console.log(`  ${label}: snapshotting rows needing backfill…`);
  const rows = await withDbRetry(
    () =>
      fetchChildRowsNeedingOrgBackfill(d, {
        batchSize: BATCH_SIZE,
        onBatch: (fetched, total) => {
          if (fetched === total || fetched % (BATCH_SIZE * 10) === 0) {
            console.log(`  ${label}: listed ${fetched}/${total} rows`);
          }
        },
      }),
    `${label} snapshot`,
  );

  if (rows.length === 0) {
    console.log(`  ${label}: nothing to backfill`);
    return { model: label, scanned: 0, updated: 0, parentNull: 0 };
  }

  console.log(`  ${label}: processing ${rows.length} rows in batches of ${BATCH_SIZE}`);

  let scanned = 0;
  let updated = 0;
  let parentNull = 0;

  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch = rows.slice(i, i + BATCH_SIZE);
    scanned += batch.length;

    const taskIds = [...new Set(batch.map((r) => r.taskId).filter(Boolean))] as string[];
    const orgByTask = await fetchTaskOrgsByIds(prisma, taskIds);

    const toUpdate: Array<{ id: string; organizationId: string }> = [];
    for (const r of batch) {
      const org = r.taskId ? orgByTask.get(r.taskId) ?? null : null;
      if (org === null) {
        parentNull++;
        continue;
      }
      toUpdate.push({ id: r.id, organizationId: org });
    }

    if (EXECUTE && toUpdate.length > 0) {
      await assignChildOrganizationIdsBatch(prisma, collection, d, toUpdate);
    }
    updated += toUpdate.length;

    console.log(
      `  ${label}: scanned ${scanned}/${rows.length} | ${EXECUTE ? 'updated' : 'would-update'} ${updated} | parent-null ${parentNull}`,
    );
  }

  return { model: label, scanned, updated, parentNull };
}

async function main(): Promise<void> {
  console.log('='.repeat(70));
  console.log('Track B / B1.5 — child organizationId backfill (inherit from parent task)');
  console.log(`Mode: ${EXECUTE ? 'EXECUTE' : 'DRY RUN'}  Batch: ${BATCH_SIZE}`);
  if (MODEL_FILTER) console.log(`Model filter: ${MODEL_FILTER}`);
  console.log('='.repeat(70));

  const models = MODEL_FILTER
    ? CHILD_MODELS.filter(
        (m) => m.delegate === MODEL_FILTER || m.label.toLowerCase() === MODEL_FILTER,
      )
    : CHILD_MODELS;

  if (MODEL_FILTER && models.length === 0) {
    console.error(`Unknown --model "${MODEL_FILTER}". Valid: ${CHILD_MODELS.map((m) => m.label).join(', ')}`);
    process.exit(1);
  }

  const results: ModelResult[] = [];
  for (const { delegate, label, collection } of models) {
    results.push(await backfillModel(delegate, label, collection));
  }

  if (!fs.existsSync(REPORT_DIR)) fs.mkdirSync(REPORT_DIR, { recursive: true });
  const file = path.join(REPORT_DIR, `backfill-child-org.${RUN_ID}.json`);
  fs.writeFileSync(file, JSON.stringify({ runId: RUN_ID, mode: EXECUTE ? 'execute' : 'dry-run', results }, null, 2));

  console.log('-'.repeat(70));
  console.table(results.reduce((acc, r) => ({ ...acc, [r.model]: { scanned: r.scanned, updated: r.updated, parentNull: r.parentNull } }), {}));
  console.log(`Report: ${file}`);
  if (!EXECUTE) console.log('\nDRY RUN — re-run with --execute to apply.');
  const parentNullTotal = results.reduce((s, r) => s + r.parentNull, 0);
  if (parentNullTotal > 0) {
    console.log(
      `\nℹ ${parentNullTotal} child rows left null (parent task missing, no org, or bad taskId). Review manually if needed.`,
    );
  }
}

main()
  .catch((err) => {
    console.error('Child backfill failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
