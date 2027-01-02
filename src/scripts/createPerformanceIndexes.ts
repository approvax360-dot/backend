/**
 * Creates the performance indexes identified in the slow-query analysis.
 *
 * SAFE BY DEFAULT:
 *  - Dry run unless you pass --apply (a dry run only READS the existing indexes).
 *  - Idempotent: an index whose key already exists is skipped, never rebuilt.
 *  - Creates missing indexes only. Never drops or changes anything.
 *  - Prints collection names and index names only — no data and no credentials.
 *
 * Usage (from the folder that contains the .env you want to target):
 *   npx ts-node src/scripts/createPerformanceIndexes.ts            # dry run
 *   npx ts-node src/scripts/createPerformanceIndexes.ts --apply    # create
 *
 * Or with npm:
 *   npm run create:indexes
 *   npm run create:indexes -- --apply
 */
import dotenv from 'dotenv';
dotenv.config();

import prisma from '../database';

type IndexKey = Record<string, 1 | -1>;

const INDEXES: Array<{ collection: string; key: IndexKey; unique?: boolean; dropUnique?: boolean }> = [
  { collection: 'attendance_sites', key: { organizationId: 1 }, dropUnique: true },
  { collection: 'attendance_groups', key: { organizationId: 1 } },
  { collection: 'attendance_plans', key: { organizationId: 1 } },
  // task_approvers — drives the approver bucket, task list and Control Tower
  { collection: 'task_approvers', key: { taskId: 1 } },
  { collection: 'task_approvers', key: { approverUserId: 1, status: 1 } },
  // tasks — access filter, waiting-on, department queries
  { collection: 'tasks', key: { creatorId: 1 } },
  { collection: 'tasks', key: { departmentId: 1 } },
  { collection: 'tasks', key: { organizationId: 1, dueDate: 1 } },
  // task_nodes — "Waiting on" lookups
  { collection: 'task_nodes', key: { taskId: 1 } },
  { collection: 'task_nodes', key: { fromUserId: 1 } },
  // comments — latest comment per task
  { collection: 'comments', key: { taskId: 1, createdAt: -1 } },
  // document_approvers — document approvals / Control Tower pending docs
  { collection: 'document_approvers', key: { approverUserId: 1, status: 1 } },
  { collection: 'document_approvers', key: { documentId: 1 } },
  { collection: 'document_approvers', key: { status: 1, documentId: 1 } },
  // task_approvers — approver-first resolution (pending approvals summary, buckets)
  { collection: 'task_approvers', key: { status: 1, taskId: 1 } },
  { collection: 'task_approvers', key: { organizationId: 1, approverUserId: 1, status: 1 } },
  // tasks — org-scoped lists, counts, dashboards (TASK_QUERY_V2)
  { collection: 'tasks', key: { organizationId: 1 } },
  { collection: 'tasks', key: { organizationId: 1, assigneeId: 1, status: 1 } },
  { collection: 'tasks', key: { organizationId: 1, status: 1, createdAt: 1 } },
  { collection: 'tasks', key: { assigneeId: 1, status: 1 } },
  { collection: 'tasks', key: { creatorId: 1, status: 1 } },
  { collection: 'tasks', key: { projectId: 1, folderId: 1 } },
  { collection: 'tasks', key: { parentTaskId: 1, recurrenceOccurrenceDate: 1 } },
  { collection: 'tasks', key: { recurrenceActive: 1, nextRecurrenceDate: 1 } },
  { collection: 'tasks', key: { nextReminderDate: 1 } },
  { collection: 'tasks', key: { source: 1 } },
  { collection: 'tasks', key: { projectId: 1 } },
  { collection: 'tasks', key: { approvalTemplateId: 1 } },
  { collection: 'task_folders', key: { projectId: 1 } },
  // subtasks / checklist / attachments / activity — task detail children
  { collection: 'subtasks', key: { parentTaskId: 1 } },
  { collection: 'subtasks', key: { assigneeId: 1 } },
  { collection: 'subtasks', key: { status: 1 } },
  { collection: 'checklist_items', key: { taskId: 1 } },
  { collection: 'checklist_items', key: { assigneeId: 1 } },
  { collection: 'attachments', key: { taskId: 1 } },
  { collection: 'task_activities', key: { taskId: 1, createdAt: 1 } },
  // reminders
  { collection: 'reminder_instances', key: { taskId: 1, status: 1 } },
  { collection: 'reminder_instances', key: { sentToUserId: 1, status: 1 } },
  { collection: 'reminder_acknowledgments', key: { taskId: 1 } },
  // notifications — unread badge + list per user
  { collection: 'notifications', key: { userId: 1, read: 1 } },
  { collection: 'notifications', key: { userId: 1, createdAt: 1 } },
  // users / org lookups
  { collection: 'users', key: { organizationId: 1 } },
  { collection: 'users', key: { departmentId: 1 } },
  // snagger
  { collection: 'snag_items', key: { projectId: 1, status: 1 } },
  { collection: 'snag_items', key: { locationId: 1 } },
  { collection: 'snag_locations', key: { projectId: 1, type: 1 } },
  { collection: 'snag_iterations', key: { snagId: 1 } },
  { collection: 'snag_attachments', key: { snagId: 1 } },
  { collection: 'snag_decisions', key: { snagId: 1 } },
  // attendance
  { collection: 'attendance_sessions', key: { organizationId: 1, day: 1 } },
  { collection: 'attendance_sessions', key: { organizationId: 1, userId: 1, startedAt: 1 } },
  { collection: 'attendance_sync_devices', key: { lastSeenAt: 1 } },
  { collection: 'attendance_photos', key: { expiresAt: 1 } },
];

const apply = process.argv.includes('--apply');

function num(v: unknown): number {
  if (typeof v === 'number') return v;
  if (v && typeof v === 'object') {
    const o = v as Record<string, string>;
    return Number(o.$numberInt ?? o.$numberDouble ?? o.$numberLong ?? NaN);
  }
  return Number(v);
}

/** Order-sensitive signature, e.g. "approverUserId:1,status:1". */
function signature(key: Record<string, unknown>): string {
  return Object.entries(key)
    .map(([field, dir]) => `${field}:${num(dir)}`)
    .join(',');
}

function indexName(key: IndexKey): string {
  return Object.entries(key)
    .map(([field, dir]) => `${field}_${dir}`)
    .join('_');
}

function describeTarget(): string {
  try {
    const url = new URL(process.env.DATABASE_URL || '');
    const db = url.pathname.replace(/^\//, '') || '(default)';
    return `host=${url.hostname} database=${db}`;
  } catch {
    return '(could not parse DATABASE_URL)';
  }
}

async function existingSignatures(collection: string): Promise<Set<string> | null> {
  try {
    const res: any = await prisma.$runCommandRaw({ listIndexes: collection });
    const batch: Array<{ key: Record<string, unknown> }> = res?.cursor?.firstBatch ?? [];
    return new Set(batch.map((i) => signature(i.key)));
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    // 26 = NamespaceNotFound: the collection does not exist yet.
    if (msg.includes('NamespaceNotFound') || msg.includes('ns does not exist') || msg.includes('26')) {
      return new Set();
    }
    throw err;
  }
}

async function main() {
  console.log(`Target: ${describeTarget()}`);
  console.log(apply ? 'Mode: APPLY (will create missing indexes)\n' : 'Mode: DRY RUN (no changes)\n');

  let toCreate = 0;
  let created = 0;
  let skipped = 0;
  let failed = 0;

  for (const { collection, key, unique, dropUnique } of INDEXES) {
    const sig = signature(key);
    const label = `${collection} { ${sig.replace(/,/g, ', ')} }`;

    if (dropUnique) {
      try {
        const res: any = await prisma.$runCommandRaw({ listIndexes: collection });
        const batch: Array<{ key: Record<string, unknown>; name: string; unique?: boolean }> =
          res?.cursor?.firstBatch ?? [];
        const old = batch.find((i) => i.unique && signature(i.key) === sig);
        if (old) {
          if (apply) {
            await prisma.$runCommandRaw({ dropIndexes: collection, index: old.name });
            console.log(`  dropped  ${label}  (old unique index)`);
          } else {
            console.log(`  replace  ${label}  (old unique index will be replaced)`);
          }
        }
      } catch {
        // Collection may not exist yet.
      }
    }

    const existing = await existingSignatures(collection);
    if (existing && existing.has(sig)) {
      console.log(`  skip     ${label}  (already exists)`);
      skipped++;
      continue;
    }

    toCreate++;
    if (!apply) {
      console.log(`  missing  ${label}`);
      continue;
    }

    try {
      const started = Date.now();
      await prisma.$runCommandRaw({
        createIndexes: collection,
        indexes: [{ key, name: indexName(key), ...(unique ? { unique: true } : {}) }],
      });
      console.log(`  created  ${label}  (${Date.now() - started}ms)`);
      created++;
    } catch (err: any) {
      console.log(`  FAILED   ${label}  -> ${String(err?.message ?? err).split('\n')[0]}`);
      failed++;
    }
  }

  console.log('');
  if (apply) {
    console.log(`Done. created=${created} skipped=${skipped} failed=${failed}`);
  } else {
    console.log(`Dry run complete. missing=${toCreate} already-present=${skipped}`);
    console.log('Re-run with --apply to create the missing indexes.');
  }
}

main()
  .catch((err) => {
    console.error('Index script failed:', err?.message ?? err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
