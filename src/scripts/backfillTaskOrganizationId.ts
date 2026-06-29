/**
 * Track B — Phase B3: Backfill Task.organizationId.
 *
 * Derives each task's organization PER ROW (never a blanket value) using the
 * shared rules in utils/taskOrgDerivation.ts, then writes it only where the
 * column is currently null. Recurring child instances inherit their resolved
 * parent's org first (release note #2).
 *
 * Guarantees demanded by the release checklist:
 *   - Dry-run mode (default) and explicit --execute
 *   - Resume support (idempotent: only null rows are touched; cursor persisted)
 *   - Batch processing (--batch N, default 500)
 *   - Progress logging
 *   - Retry of failed batches
 *   - No blanket updateMany(); per-row derivation only; never a guessed org
 *   - Four reports: audit, conflict, orphan, summary
 *
 * Rollback: this script only SETS organizationId on rows where it was null. To
 * roll back a run, clear the rows it touched — their ids are listed in the audit
 * report (action === 'updated'):
 *   db.tasks.updateMany(
 *     { _id: { $in: [<ids from audit report>] } },
 *     { $set: { organizationId: null } }
 *   )
 * Do NOT clear rows whose org pre-existed (action === 'already-set').
 *
 * Usage:
 *   ts-node src/scripts/backfillTaskOrganizationId.ts             # dry run
 *   ts-node src/scripts/backfillTaskOrganizationId.ts --execute   # write
 *   ts-node src/scripts/backfillTaskOrganizationId.ts --execute --batch 1000
 *   ts-node src/scripts/backfillTaskOrganizationId.ts --execute --reset   # ignore saved cursor
 */

import { PrismaClient } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import { deriveTaskOrganizationId, creatorProjectMismatch } from '../utils/taskOrgDerivation';
import { RAW_TASK_SELECT, buildTaskOrgSources } from '../utils/taskOrgFetch';
import {
  countTasksNeedingOrgBackfill,
  countTasksWithOrg,
  fetchAllTasksNeedingOrgBackfill,
  taskNeedsOrgBackfillWhere,
  taskRowHasOrg,
} from '../utils/taskOrgFilters';

const prisma = new PrismaClient({ log: ['error'] });

const args = process.argv.slice(2);
const EXECUTE = args.includes('--execute');
const RESET = args.includes('--reset');
const MAX_RETRIES = 3;
const BATCH_SIZE = (() => {
  const i = args.indexOf('--batch');
  if (i >= 0 && args[i + 1]) {
    const n = parseInt(args[i + 1], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 500;
})();

const REPORT_DIR = path.resolve(__dirname, '../../reports');
const STATE_FILE = path.join(REPORT_DIR, 'backfill-task-org.state.json');
const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-');

interface RunState {
  lastProcessedId: string | null;
  updated: number;
  alreadySet: number;
  orphans: number;
  conflicts: number;
  failedIds: string[];
}

interface AuditRow {
  id: string;
  action:
    | 'updated'
    | 'already-set'
    | 'conflict-skipped'
    | 'orphan-skipped'
    | 'dry-run-would-update';
  organizationId: string | null;
  chosenSource: string | null;
  distinctOrgIds: string[];
}

function ensureReportDir(): void {
  if (!fs.existsSync(REPORT_DIR)) fs.mkdirSync(REPORT_DIR, { recursive: true });
}

function loadState(): RunState {
  if (!RESET && fs.existsSync(STATE_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) as RunState;
    } catch {
      /* fall through to fresh state */
    }
  }
  return { lastProcessedId: null, updated: 0, alreadySet: 0, orphans: 0, conflicts: 0, failedIds: [] };
}

function saveState(state: RunState): void {
  if (!EXECUTE) return; // dry-run never persists a cursor
  ensureReportDir();
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function writeReport(name: string, payload: unknown): string {
  ensureReportDir();
  const file = path.join(REPORT_DIR, `backfill-task-org.${name}.${RUN_ID}.json`);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2));
  return file;
}

async function processBatch(
  batch: Array<Record<string, any>>,
  audit: AuditRow[],
  conflicts: unknown[],
  orphans: unknown[],
  state: RunState,
): Promise<void> {
  // Resolve org sources via batched id lookups (no nested required relations).
  const sourcesById = await buildTaskOrgSources(prisma, batch as any, { resolveParents: true });

  for (const task of batch) {
    const sources = sourcesById.get(task.id)!;
    const result = deriveTaskOrganizationId(sources);

    // Always surface conflicts/orphans (for manual review + command center),
    // independent of whether a value was previously written.
    if (result.isConflict) {
      state.conflicts++;
      const cp = creatorProjectMismatch(sources);
      conflicts.push({
        id: task.id,
        disposition: 'NeedsManualReview',
        currentOrganizationId: task.organizationId ?? null,
        distinctOrgIds: result.distinctOrgIds,
        candidates: result.candidates,
        creatorProjectMismatch: cp.mismatch,
        creatorOrg: cp.creatorOrg,
        projectOrg: cp.projectOrg,
      });
    }
    if (result.isOrphan) {
      state.orphans++;
      orphans.push({ id: task.id, disposition: 'Orphan', parentTaskId: task.parentTaskId ?? null });
    }

    // Respect a pre-existing value (idempotent resume); never overwrite.
    if (taskRowHasOrg(task)) {
      state.alreadySet++;
      audit.push({
        id: task.id,
        action: 'already-set',
        organizationId: task.organizationId,
        chosenSource: result.chosenSource,
        distinctOrgIds: result.distinctOrgIds,
      });
      continue;
    }

    // POLICY: only 'clean' rows are assignable. Conflicts and orphans are NEVER
    // auto-assigned — they stay null and are held for explicit human resolution.
    if (!result.assignable) {
      audit.push({
        id: task.id,
        action: result.status === 'conflict' ? 'conflict-skipped' : 'orphan-skipped',
        organizationId: null,
        chosenSource: null,
        distinctOrgIds: result.distinctOrgIds,
      });
      continue;
    }

    if (EXECUTE) {
      // Per-row write. NEVER updateMany — that would merge tenants.
      await prisma.task.update({
        where: { id: task.id },
        data: { organizationId: result.organizationId },
      });
      state.updated++;
      audit.push({
        id: task.id,
        action: 'updated',
        organizationId: result.organizationId,
        chosenSource: result.chosenSource,
        distinctOrgIds: result.distinctOrgIds,
      });
    } else {
      state.updated++;
      audit.push({
        id: task.id,
        action: 'dry-run-would-update',
        organizationId: result.organizationId,
        chosenSource: result.chosenSource,
        distinctOrgIds: result.distinctOrgIds,
      });
    }
  }
}

async function main(): Promise<void> {
  console.log('='.repeat(70));
  console.log(`Track B / B3 — Task.organizationId backfill`);
  console.log(`Mode: ${EXECUTE ? 'EXECUTE (writes enabled)' : 'DRY RUN (no writes)'}`);
  console.log(`Batch size: ${BATCH_SIZE}  Reset cursor: ${RESET}`);
  console.log('='.repeat(70));

  const needsBackfill = await countTasksNeedingOrgBackfill(prisma);
  const alreadySet = await countTasksWithOrg(prisma);
  console.log(`Tasks needing backfill: ${needsBackfill} | already set: ${alreadySet}`);

  const state = loadState();
  if (RESET && fs.existsSync(STATE_FILE)) {
    fs.unlinkSync(STATE_FILE);
    console.log('Reset: cleared saved cursor/state.');
  }

  const audit: AuditRow[] = [];
  const conflicts: unknown[] = [];
  const orphans: unknown[] = [];
  let processed = 0;

  // EXECUTE: always fetch the next batch of rows still needing backfill (no UUID
  // cursor — migrated rows drop out of the filter automatically).
  // DRY RUN: load the full bounded set once (orphans stay in filter, so cursor
  // pagination would loop forever on MongoDB UUID _id).
  if (EXECUTE) {
    for (;;) {
      const batch = (await prisma.task.findMany({
        where: taskNeedsOrgBackfillWhere(),
        orderBy: { id: 'asc' },
        take: BATCH_SIZE,
        select: RAW_TASK_SELECT,
      })) as Array<Record<string, any>>;
      if (batch.length === 0) break;

      try {
        await processBatch(batch, audit, conflicts, orphans, state);
      } catch (err) {
        console.error(`Batch failed:`, err);
        for (const t of batch) if (!state.failedIds.includes(t.id)) state.failedIds.push(t.id);
      }

      processed += batch.length;
      saveState(state);
      console.log(
        `Processed ${processed} | updated ${state.updated} | already-set ${state.alreadySet} | orphans ${state.orphans} | conflicts ${state.conflicts} | failed ${state.failedIds.length}`,
      );
    }
  } else {
    const rows = await fetchAllTasksNeedingOrgBackfill(prisma, RAW_TASK_SELECT, {
      batchSize: BATCH_SIZE,
      onBatch: (done, total) => console.log(`  loaded ${done}/${total} for dry run`),
    });
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
      const batch = rows.slice(i, i + BATCH_SIZE);
      await processBatch(batch as Array<Record<string, any>>, audit, conflicts, orphans, state);
      processed += batch.length;
      console.log(
        `Processed ${processed}/${rows.length} | would-update ${state.updated} | orphans ${state.orphans} | conflicts ${state.conflicts}`,
      );
    }
  }

  // Retry pass for any failed ids.
  for (let attempt = 1; attempt <= MAX_RETRIES && state.failedIds.length > 0; attempt++) {
    const retryIds = [...state.failedIds];
    state.failedIds = [];
    console.log(`Retry attempt ${attempt} for ${retryIds.length} failed rows...`);
    const batch = (await prisma.task.findMany({ where: { id: { in: retryIds } }, select: RAW_TASK_SELECT })) as Array<Record<string, any>>;
    try {
      await processBatch(batch, audit, conflicts, orphans, state);
    } catch (err) {
      console.error(`Retry attempt ${attempt} failed:`, err);
      for (const t of batch) if (!state.failedIds.includes(t.id)) state.failedIds.push(t.id);
    }
    saveState(state);
  }

  const summary = {
    runId: RUN_ID,
    mode: EXECUTE ? 'execute' : 'dry-run',
    batchSize: BATCH_SIZE,
    totalProcessed: processed,
    updated: state.updated,
    alreadySet: state.alreadySet,
    orphans: state.orphans,
    conflicts: state.conflicts,
    stillFailed: state.failedIds.length,
    failedIds: state.failedIds,
    finishedAt: new Date().toISOString(),
  };

  const auditFile = writeReport('audit', audit);
  const conflictFile = writeReport('conflict', conflicts);
  const orphanFile = writeReport('orphan', orphans);
  const summaryFile = writeReport('summary', summary);

  console.log('-'.repeat(70));
  console.log('B3 backfill complete.');
  console.table({
    updated: state.updated,
    alreadySet: state.alreadySet,
    orphans: state.orphans,
    conflicts: state.conflicts,
    stillFailed: state.failedIds.length,
  });
  console.log(`Audit report:    ${auditFile}`);
  console.log(`Conflict report: ${conflictFile}`);
  console.log(`Orphan report:   ${orphanFile}`);
  console.log(`Summary report:  ${summaryFile}`);
  if (!EXECUTE) {
    console.log('\nDRY RUN — no rows were written. Re-run with --execute to apply.');
  }
  if (state.conflicts > 0) {
    console.log(`\n⚠ ${state.conflicts} CONFLICT rows NOT assigned (sources disagree) → NeedsManualReview. Excluded from B7.`);
  }
  if (state.orphans > 0) {
    console.log(`⚠ ${state.orphans} ORPHAN rows left NULL (no derivable org) → manual review. Excluded from B7.`);
  }
}

main()
  .catch((err) => {
    console.error('Backfill failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
