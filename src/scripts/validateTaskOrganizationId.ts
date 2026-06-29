/**
 * Track B — Phase B4: Validate Task.organizationId after backfill.
 *
 * Read-only. Certifies the backfill before the read switch / contract phase.
 * Produces a validation report and exits non-zero if any MANDATORY check fails,
 * so it can gate CI / a release pipeline.
 *
 * Usage:
 *   ts-node src/scripts/validateTaskOrganizationId.ts
 *   ts-node src/scripts/validateTaskOrganizationId.ts --fast      # counts + child nullOrg only (~1 min)
 *   ts-node src/scripts/validateTaskOrganizationId.ts --batch 500   # smaller batches for flaky Atlas
 *   ts-node src/scripts/validateTaskOrganizationId.ts --allow-null
 */
import { PrismaClient } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import { withDbRetry } from '../utils/childOrgBackfill';
import { deriveTaskOrganizationId } from '../utils/taskOrgDerivation';
import { RAW_TASK_SELECT, buildTaskOrgSources } from '../utils/taskOrgFetch';
import {
  childNeedsOrgBackfillWhere,
  countTasksNeedingOrgBackfill,
  countTasksWithOrg,
  fetchAllTasksNeedingOrgBackfill,
} from '../utils/taskOrgFilters';

const prisma = new PrismaClient({ log: ['error'] });
const args = process.argv.slice(2);
const ALLOW_NULL = args.includes('--allow-null');
const FAST = args.includes('--fast');
const SCAN_BATCH = (() => {
  const i = args.indexOf('--batch');
  if (i >= 0 && args[i + 1]) {
    const n = parseInt(args[i + 1], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 500;
})();

const REPORT_DIR = path.resolve(__dirname, '../../reports');
const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-');

interface CheckResult {
  name: string;
  mandatory: boolean;
  passed: boolean;
  mismatchCount: number;
  sampleMismatches: unknown[];
  note?: string;
}

function ensureReportDir(): void {
  if (!fs.existsSync(REPORT_DIR)) fs.mkdirSync(REPORT_DIR, { recursive: true });
}

const SAMPLE_CAP = 50;
function pushSample(arr: unknown[], item: unknown): void {
  if (arr.length < SAMPLE_CAP) arr.push(item);
}

type Delegate = {
  count: (args?: any) => Promise<number>;
  findMany: (args: any) => Promise<any[]>;
};

/** Bounded skip/take scan — survives Atlas blips when combined with withDbRetry. */
async function forEachBatched(
  delegate: Delegate,
  opts: {
    where?: unknown;
    select: unknown;
    batchSize: number;
    label: string;
  },
  processBatch: (batch: any[]) => Promise<void> | void,
): Promise<number> {
  const total = await withDbRetry(() => delegate.count({ where: opts.where }), `${opts.label} count`);
  if (total === 0) return 0;

  let skip = 0;
  let processed = 0;
  while (skip < total) {
    const batch = await withDbRetry(
      () =>
        delegate.findMany({
          where: opts.where,
          orderBy: { id: 'asc' },
          skip,
          take: opts.batchSize,
          select: opts.select,
        }),
      `${opts.label} batch @${skip}`,
    );
    if (batch.length === 0) break;
    await processBatch(batch);
    processed += batch.length;
    skip += batch.length;
    if (processed % (opts.batchSize * 5) === 0 || processed === total) {
      console.log(`  ${opts.label}: ${processed}/${total}`);
    }
    if (batch.length < opts.batchSize) break;
  }
  return processed;
}

async function main(): Promise<void> {
  console.log('='.repeat(70));
  console.log('Track B / B4 — Task.organizationId validation (read-only)');
  console.log(`Mode: ${FAST ? 'FAST (counts + child nullOrg)' : 'FULL'}  Batch: ${SCAN_BATCH}`);
  console.log('='.repeat(70));

  const checks: CheckResult[] = [];

  const total = await withDbRetry(() => prisma.task.count(), 'task count');
  const nullCount = await withDbRetry(() => countTasksNeedingOrgBackfill(prisma), 'null task count');
  const setCount = await withDbRetry(() => countTasksWithOrg(prisma), 'set task count');
  console.log(`Counts: total=${total} set=${setCount} needsBackfill=${nullCount}`);

  checks.push({
    name: 'Count: total reconciles (set + null === total)',
    mandatory: true,
    passed: setCount + nullCount === total,
    mismatchCount: Math.abs(total - (setCount + nullCount)),
    sampleMismatches: [],
    note: `total=${total} set=${setCount} null=${nullCount}`,
  });

  let cleanPending = 0;
  let conflictNull = 0;
  let orphanNull = 0;
  const cleanPendingSample: unknown[] = [];
  if (nullCount > 0) {
    console.log(`Classifying ${nullCount} tasks needing backfill…`);
    const unassignedRows = await withDbRetry(
      () => fetchAllTasksNeedingOrgBackfill(prisma, RAW_TASK_SELECT, { batchSize: SCAN_BATCH }),
      'fetch unassigned tasks',
    );
    for (let i = 0; i < unassignedRows.length; i += SCAN_BATCH) {
      const batch = unassignedRows.slice(i, i + SCAN_BATCH);
      const sources = await withDbRetry(
        () => buildTaskOrgSources(prisma, batch, { resolveParents: true }),
        'classify sources',
      );
      for (const t of batch) {
        const result = deriveTaskOrganizationId(sources.get(t.id)!);
        if (result.status === 'conflict') conflictNull++;
        else if (result.status === 'orphan') orphanNull++;
        else {
          cleanPending++;
          pushSample(cleanPendingSample, { id: t.id });
        }
      }
    }
  }

  checks.push({
    name: 'No CLEAN rows left unassigned (backfill complete)',
    mandatory: !ALLOW_NULL,
    passed: cleanPending === 0,
    mismatchCount: cleanPending,
    sampleMismatches: cleanPendingSample,
    note: `null breakdown: clean-pending=${cleanPending} conflict=${conflictNull} orphan=${orphanNull}`,
  });
  checks.push({
    name: 'B7 gate: organizationId NULL = 0 (after conflicts+orphans resolved)',
    mandatory: false,
    passed: nullCount === 0,
    mismatchCount: nullCount,
    sampleMismatches: [],
    note:
      nullCount > 0
        ? `${conflictNull} conflicts + ${orphanNull} orphans must be manually resolved before B7`
        : undefined,
  });

  const taskOrg = new Map<string, string | null>();
  const creatorMismatch: unknown[] = [];
  const projectMismatch: unknown[] = [];
  const departmentMismatch: unknown[] = [];
  const parentMismatch: unknown[] = [];
  const conflicts: unknown[] = [];
  let creatorBad = 0;
  let projectBad = 0;
  let deptBad = 0;
  let parentBad = 0;
  let conflictCount = 0;

  if (!FAST) {
    console.log('Scanning tasks (integrity checks)…');
    await forEachBatched(
      prisma.task,
      { select: RAW_TASK_SELECT, batchSize: SCAN_BATCH, label: 'tasks' },
      async (batch) => {
        const sources = await withDbRetry(
          () => buildTaskOrgSources(prisma, batch, { resolveParents: false }),
          'task org sources',
        );
        for (const t of batch) {
          taskOrg.set(t.id, t.organizationId ?? null);
          const org = t.organizationId ?? null;
          if (org === null) continue;

          const s = sources.get(t.id)!;
          const creatorOrg = s.creator?.organizationId ?? null;
          const projectOrg = s.project?.organizationId ?? null;
          const deptOrg = s.department?.organizationId ?? null;

          if (creatorOrg !== null && creatorOrg !== org) {
            creatorBad++;
            pushSample(creatorMismatch, { id: t.id, taskOrg: org, creatorOrg });
          }
          if (projectOrg !== null && projectOrg !== org) {
            projectBad++;
            pushSample(projectMismatch, { id: t.id, taskOrg: org, projectOrg });
          }
          if (deptOrg !== null && deptOrg !== org) {
            deptBad++;
            pushSample(departmentMismatch, { id: t.id, taskOrg: org, deptOrg });
          }
          if (creatorOrg !== null && projectOrg !== null && creatorOrg !== projectOrg) {
            conflictCount++;
            pushSample(conflicts, { id: t.id, taskOrg: org, creatorOrg, projectOrg });
          }
        }
      },
    );

    console.log('Scanning recurring parent/child pairs…');
    await forEachBatched(
      prisma.task,
      {
        where: { NOT: { parentTaskId: null } },
        select: { id: true, organizationId: true, parentTaskId: true },
        batchSize: SCAN_BATCH,
        label: 'recurring children',
      },
      async (batch) => {
        for (const child of batch) {
          let parentOrg: string | null;
          if (taskOrg.has(child.parentTaskId)) {
            parentOrg = taskOrg.get(child.parentTaskId) ?? null;
          } else {
            const parent = await withDbRetry(
              () =>
                prisma.task.findUnique({
                  where: { id: child.parentTaskId },
                  select: { organizationId: true },
                }),
              'parent lookup',
            );
            parentOrg = parent?.organizationId ?? null;
            taskOrg.set(child.parentTaskId, parentOrg);
          }
          const childOrg = child.organizationId ?? null;
          if (parentOrg !== null && childOrg !== parentOrg) {
            parentBad++;
            pushSample(parentMismatch, {
              id: child.id,
              childOrg,
              parentId: child.parentTaskId,
              parentOrg,
            });
          }
        }
      },
    );

    checks.push({
      name: '#1 Task → Creator',
      mandatory: true,
      passed: creatorBad === 0,
      mismatchCount: creatorBad,
      sampleMismatches: creatorMismatch,
    });
    checks.push({
      name: '#2 Task → Project (creator≠project surfaced as conflict)',
      mandatory: false,
      passed: projectBad === 0,
      mismatchCount: projectBad,
      sampleMismatches: projectMismatch,
      note: 'mismatches here are expected for conflict rows; see conflict report',
    });
    checks.push({
      name: '#3 Task → Department',
      mandatory: false,
      passed: deptBad === 0,
      mismatchCount: deptBad,
      sampleMismatches: departmentMismatch,
    });
    checks.push({
      name: '#4 Task → Recurring Parent',
      mandatory: true,
      passed: parentBad === 0,
      mismatchCount: parentBad,
      sampleMismatches: parentMismatch,
    });
  } else {
    checks.push({
      name: 'Integrity scans (#1–#4)',
      mandatory: false,
      passed: true,
      mismatchCount: 0,
      sampleMismatches: [],
      note: 'SKIPPED — re-run without --fast for full creator/project/parent checks',
    });
  }

  async function childNullCheck(
    model: string,
    label: string,
  ): Promise<CheckResult> {
    const delegate = (prisma as any)[model];
    try {
      await withDbRetry(
        () => delegate.findFirst({ select: { id: true, organizationId: true } }),
        `${label} probe`,
      );
    } catch {
      return {
        name: label,
        mandatory: false,
        passed: false,
        mismatchCount: 0,
        sampleMismatches: [],
        note: `SKIPPED — ${model}.organizationId column missing`,
      };
    }

    const nullOrg = (await withDbRetry(
      () => delegate.count({ where: childNeedsOrgBackfillWhere() }),
      `${label} null count`,
    )) as number;
    return {
      name: label,
      mandatory: true,
      passed: nullOrg === 0,
      mismatchCount: nullOrg,
      sampleMismatches: [],
      note: nullOrg > 0 ? `${nullOrg} rows still missing organizationId — run backfill:child-org` : undefined,
    };
  }

  async function childIntegrityCheck(
    model: 'reminderInstance' | 'comment' | 'taskActivity',
    label: string,
  ): Promise<CheckResult> {
    if (FAST) return childNullCheck(model, `${label} (nullOrg count)`);

    const delegate = (prisma as any)[model];
    try {
      await delegate.findFirst({ select: { id: true, organizationId: true } });
    } catch {
      return {
        name: label,
        mandatory: false,
        passed: false,
        mismatchCount: 0,
        sampleMismatches: [],
        note: `SKIPPED — ${model}.organizationId column missing`,
      };
    }

    const nullOrg = (await withDbRetry(
      () => delegate.count({ where: childNeedsOrgBackfillWhere() }),
      `${label} null count`,
    )) as number;
    if (nullOrg > 0) {
      return {
        name: label,
        mandatory: true,
        passed: false,
        mismatchCount: nullOrg,
        sampleMismatches: [],
        note: `${nullOrg} rows missing organizationId — run backfill:child-org first`,
      };
    }

    let bad = 0;
    const samples: unknown[] = [];
    console.log(`Scanning ${model} (child org vs parent)…`);
    await forEachBatched(
      delegate,
      {
        select: { id: true, taskId: true, organizationId: true },
        batchSize: SCAN_BATCH,
        label: model,
      },
      async (rows) => {
        for (const r of rows) {
          if (!r.taskId) continue;
          let parentOrg: string | null;
          if (taskOrg.has(r.taskId)) {
            parentOrg = taskOrg.get(r.taskId) ?? null;
          } else {
            const parent = await withDbRetry(
              () =>
                prisma.task.findUnique({
                  where: { id: r.taskId },
                  select: { organizationId: true },
                }),
              'child parent lookup',
            );
            parentOrg = parent?.organizationId ?? null;
            taskOrg.set(r.taskId, parentOrg);
          }
          const childOrg = r.organizationId ?? null;
          if (parentOrg !== null && childOrg !== parentOrg) {
            bad++;
            pushSample(samples, { id: r.id, taskId: r.taskId, childOrg, parentOrg });
          }
        }
      },
    );
    return { name: label, mandatory: true, passed: bad === 0, mismatchCount: bad, sampleMismatches: samples };
  }

  console.log('Child-table checks…');
  checks.push(await childIntegrityCheck('reminderInstance', '#5 Task → Reminder'));
  checks.push(await childIntegrityCheck('comment', '#6 Task → Comment'));
  checks.push(await childIntegrityCheck('taskActivity', '#7 Task → Activity'));

  const mandatoryFailures = checks.filter((c) => c.mandatory && !c.passed);
  const readyForB7 =
    nullCount === 0 && conflictNull === 0 && orphanNull === 0 && mandatoryFailures.length === 0;
  const report = {
    runId: RUN_ID,
    finishedAt: new Date().toISOString(),
    mode: FAST ? 'fast' : 'full',
    batchSize: SCAN_BATCH,
    counts: { total, set: setCount, null: nullCount },
    nullBreakdown: { cleanPending, conflict: conflictNull, orphan: orphanNull },
    conflicts: { creatorVsProject: conflictCount, sample: conflicts },
    checks,
    verdict: mandatoryFailures.length === 0 ? 'PASS' : 'FAIL',
    readyForB7,
  };

  ensureReportDir();
  const file = path.join(REPORT_DIR, `validate-task-org.${RUN_ID}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2));

  console.log('\nResults:');
  for (const c of checks) {
    const tag = c.passed ? 'PASS' : c.mandatory ? 'FAIL' : 'WARN';
    console.log(`  [${tag}] ${c.name} — mismatches: ${c.mismatchCount}${c.note ? ` (${c.note})` : ''}`);
  }
  console.log(`\nNULL breakdown — clean-pending: ${cleanPending} | conflict: ${conflictNull} | orphan: ${orphanNull}`);
  if (!FAST) console.log(`Conflict rows (creator≠project): ${conflictCount}`);
  console.log(`Validation report: ${file}`);
  console.log(`\nVERDICT: ${report.verdict}  |  Ready for B7: ${readyForB7 ? 'YES' : 'NO'}`);

  if (mandatoryFailures.length > 0) {
    console.log('\nMandatory checks failed — backfill is NOT certified. Do not proceed to B5/B7.');
    process.exitCode = 1;
  }
  if (!FAST && conflictCount > 0) {
    console.log(`\n⚠ ${conflictCount} conflict rows must be resolved before B7 contract (not gating B4).`);
  }
  if (FAST && nullCount === 0 && cleanPending === 0) {
    console.log('\nℹ Fast validation passed. Run without --fast for full integrity scan when network is stable.');
  }
}

main()
  .catch((err) => {
    console.error('Validation failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
