/**
 * Track B — Migration Command Center.
 *
 * One read-only snapshot of the whole org-id migration. Not logs — a single
 * dashboard you can run any time to answer "where are we, and is it safe to
 * move to B7?". Aggregates live DB counts with the latest B4 validation and B5
 * shadow-read reports, plus the current per-domain read-path flags.
 *
 * Usage:
 *   ts-node src/scripts/migrationCommandCenter.ts
 */
import { PrismaClient } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import { deriveTaskOrganizationId } from '../utils/taskOrgDerivation';
import { RAW_TASK_SELECT, buildTaskOrgSources } from '../utils/taskOrgFetch';
import {
  countTasksNeedingOrgBackfill,
  countTasksWithOrg,
  fetchAllTasksNeedingOrgBackfill,
  taskNeedsOrgBackfillWhere,
  childNeedsOrgBackfillWhere,
} from '../utils/taskOrgFilters';
import { allQueryModes } from '../utils/featureFlags';

const prisma = new PrismaClient({ log: ['error'] });
const REPORT_DIR = path.resolve(__dirname, '../../reports');
const SCAN_BATCH = 1000;

function latestReport(prefix: string): any | null {
  if (!fs.existsSync(REPORT_DIR)) return null;
  const files = fs
    .readdirSync(REPORT_DIR)
    .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
    .sort()
    .reverse();
  if (files.length === 0) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(REPORT_DIR, files[0]), 'utf-8'));
  } catch {
    return null;
  }
}

async function classifyNulls(): Promise<{ cleanPending: number; conflict: number; orphan: number }> {
  let cleanPending = 0;
  let conflict = 0;
  let orphan = 0;
  const rows = await fetchAllTasksNeedingOrgBackfill(prisma, RAW_TASK_SELECT, { batchSize: SCAN_BATCH });
  for (let i = 0; i < rows.length; i += SCAN_BATCH) {
    const batch = rows.slice(i, i + SCAN_BATCH);
    const sources = await buildTaskOrgSources(prisma, batch, { resolveParents: true });
    for (const t of batch) {
      const r = deriveTaskOrganizationId(sources.get(t.id)!);
      if (r.status === 'conflict') conflict++;
      else if (r.status === 'orphan') orphan++;
      else cleanPending++;
    }
  }
  return { cleanPending, conflict, orphan };
}

/** Best-effort child-table coverage. Skips a model if it has no org column yet. */
async function childCoverage(): Promise<Record<string, { total: number; nullOrg: number | 'n/a' }>> {
  const models: Array<[string, string]> = [
    ['comment', 'Comment'],
    ['taskActivity', 'TaskActivity'],
    ['taskApprover', 'TaskApprover'],
    ['attachment', 'Attachment'],
    ['checklistItem', 'ChecklistItem'],
    ['reminderInstance', 'ReminderInstance'],
    ['reminderAcknowledgment', 'ReminderAcknowledgment'],
  ];
  const out: Record<string, { total: number; nullOrg: number | 'n/a' }> = {};
  for (const [delegate, label] of models) {
    const d = (prisma as any)[delegate];
    try {
      const total = await d.count();
      const nullOrg = await d.count({ where: childNeedsOrgBackfillWhere() });
      out[label] = { total, nullOrg };
    } catch {
      out[label] = { total: await d.count().catch(() => 0), nullOrg: 'n/a' };
    }
  }
  return out;
}

async function main(): Promise<void> {
  console.log('Loading migration status from database…');
  const total = await prisma.task.count();
  console.log(`  ${total} tasks — counting org coverage…`);
  const migrated = await countTasksWithOrg(prisma);
  const pending = await countTasksNeedingOrgBackfill(prisma);
  console.log(`  ${migrated} migrated, ${pending} need backfill — classifying…`);

  const nulls = await classifyNulls();
  const children = await childCoverage();
  const flags = allQueryModes();

  const validation = latestReport('validate-task-org.');
  const shadow = latestReport('shadow-read-task-org.');

  const validationVerdict: string = validation?.verdict ?? 'NOT RUN';
  const shadowPct =
    shadow && typeof shadow.orgsChecked === 'number' && shadow.orgsChecked > 0
      ? (((shadow.orgsChecked - (shadow.mismatchedOrgs ?? 0)) / shadow.orgsChecked) * 100).toFixed(2)
      : 'N/A';

  const readPath =
    flags.task === 'v2' ? 'V2 (org equality)' : flags.task === 'shadow' ? 'Shadow' : 'Legacy';

  const readyForB7 =
    nulls.cleanPending === 0 &&
    nulls.conflict === 0 &&
    nulls.orphan === 0 &&
    validationVerdict === 'PASS' &&
    shadowPct === '100.00';

  console.log('\n' + '='.repeat(60));
  console.log('  ApprovaX — Track B Migration Command Center');
  console.log('='.repeat(60));
  console.table({
    'Total Tasks': total,
    Migrated: migrated,
    'Needs backfill': pending,
    'Pending (clean)': nulls.cleanPending,
    Conflicts: nulls.conflict,
    Orphans: nulls.orphan,
    Validation: validationVerdict,
    'Shadow Read %': shadowPct,
    'Read Path': readPath,
    'Ready for B7': readyForB7 ? 'YES ✅' : 'NO ❌',
  });

  console.log('\nChild-table org coverage:');
  console.table(children);

  console.log('\nRead-path flags (per domain):');
  console.table(flags);

  if (validation == null) console.log('\nℹ No validation report found — run `npm run validate:task-org`.');
  if (shadow == null) console.log('ℹ No shadow-read report found — run `npm run shadow:task-org`.');

  const snapshot = {
    at: new Date().toISOString(),
    tasks: { total, migrated, pending, ...nulls },
    children,
    flags,
    validationVerdict,
    shadowReadPct: shadowPct,
    readPath,
    readyForB7,
  };
  if (!fs.existsSync(REPORT_DIR)) fs.mkdirSync(REPORT_DIR, { recursive: true });
  const file = path.join(REPORT_DIR, 'command-center.latest.json');
  fs.writeFileSync(file, JSON.stringify(snapshot, null, 2));
  console.log(`\nSnapshot written: ${file}`);
}

main()
  .catch((err) => {
    console.error('Command center failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
