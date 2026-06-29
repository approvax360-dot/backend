/**
 * List tasks still missing organizationId — orphans, clean-pending, conflicts.
 *
 * Usage:
 *   ts-node src/scripts/listOrphanTasks.ts
 *   ts-node src/scripts/listOrphanTasks.ts --json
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
} from '../utils/taskOrgFilters';

const prisma = new PrismaClient({ log: ['error'] });
const args = process.argv.slice(2);
const WRITE_JSON = args.includes('--json');
const REPORT_DIR = path.resolve(__dirname, '../../reports');

export interface OrphanRow {
  id: string;
  title: string;
  status: string;
  parentTaskId: string | null;
  creatorId: string | null;
  creatorExists: boolean;
  assigneeId: string | null;
  departmentId: string | null;
  projectId: string | null;
  parentHasOrg: boolean;
  parentOrganizationId: string | null;
  suggestedAction: 'inherit-from-parent' | 'assign-manual' | 'archive-or-delete' | 'run-backfill';
  suggestedOrganizationId: string | null;
  reason: string;
}

async function main(): Promise<void> {
  console.log('='.repeat(70));
  console.log('Track B — Unassigned task report (read-only)');
  console.log('='.repeat(70));

  const total = await prisma.task.count();
  const set = await countTasksWithOrg(prisma);
  const needsBackfill = await countTasksNeedingOrgBackfill(prisma);
  console.log(`Tasks: ${total} total | ${set} migrated | ${needsBackfill} need organizationId\n`);

  if (needsBackfill === 0) {
    console.log('Nothing to resolve — proceed to child backfill, shadow, and B6.');
    return;
  }

  console.log(`Loading ${needsBackfill} tasks (single bounded scan, not UUID cursor)…`);
  const rows = await fetchAllTasksNeedingOrgBackfill(
    prisma,
    { ...RAW_TASK_SELECT, title: true, status: true },
    {
      batchSize: 500,
      onBatch: (done, total) => console.log(`  loaded ${done}/${total}`),
    },
  );

  if (rows.length !== needsBackfill) {
    console.warn(`⚠ Loaded ${rows.length} rows but count was ${needsBackfill} — using loaded set.`);
  }

  const orphans: OrphanRow[] = [];
  const cleanPending: Array<{ id: string; title: string; organizationId: string; source: string }> = [];
  let conflicts = 0;

  for (let i = 0; i < rows.length; i += 200) {
    const batch = rows.slice(i, i + 200);
    const sources = await buildTaskOrgSources(prisma, batch, { resolveParents: true });

    const creatorIds = [...new Set(batch.map((t) => t.creatorId).filter(Boolean))] as string[];
    const existingCreators = new Set(
      creatorIds.length
        ? (await prisma.user.findMany({ where: { id: { in: creatorIds } }, select: { id: true } })).map((u) => u.id)
        : [],
    );

    const parentIds = [...new Set(batch.map((t) => t.parentTaskId).filter(Boolean))] as string[];
    const parentOrgs = new Map<string, string | null>();
    if (parentIds.length) {
      const parents = await prisma.task.findMany({
        where: { id: { in: parentIds } },
        select: { id: true, organizationId: true },
      });
      for (const p of parents) parentOrgs.set(p.id, p.organizationId ?? null);
    }

    for (const t of batch) {
      const result = deriveTaskOrganizationId(sources.get(t.id)!);

      if (result.status === 'clean') {
        cleanPending.push({
          id: t.id,
          title: t.title,
          organizationId: result.organizationId!,
          source: result.chosenSource ?? '?',
        });
        continue;
      }
      if (result.status === 'conflict') {
        conflicts++;
        continue;
      }

      const parentOrg = t.parentTaskId ? parentOrgs.get(t.parentTaskId) ?? null : null;
      const parentHasOrg = parentOrg != null && parentOrg !== '';
      const creatorExists = t.creatorId ? existingCreators.has(t.creatorId) : false;

      let suggestedAction: OrphanRow['suggestedAction'] = 'assign-manual';
      let suggestedOrganizationId: string | null = null;
      let reason = 'No org from parent, creator, assignee, department, or project.';

      if (parentHasOrg) {
        suggestedAction = 'inherit-from-parent';
        suggestedOrganizationId = parentOrg;
        reason = 'Parent task has organizationId; safe to inherit (recurring child).';
      } else if (!creatorExists && t.creatorId) {
        suggestedAction = 'archive-or-delete';
        reason = `creatorId ${t.creatorId} points to a deleted user and no other source resolves.`;
      } else if (t.status === 'completed') {
        suggestedAction = 'archive-or-delete';
        reason = 'Completed task with no tenant source — candidate for archive/delete.';
      }

      orphans.push({
        id: t.id,
        title: t.title,
        status: t.status,
        parentTaskId: t.parentTaskId ?? null,
        creatorId: t.creatorId ?? null,
        creatorExists,
        assigneeId: t.assigneeId ?? null,
        departmentId: t.departmentId ?? null,
        projectId: t.projectId ?? null,
        parentHasOrg,
        parentOrganizationId: parentOrg,
        suggestedAction,
        suggestedOrganizationId,
        reason,
      });
    }
  }

  const byAction = {
    'inherit-from-parent': orphans.filter((o) => o.suggestedAction === 'inherit-from-parent'),
    'assign-manual': orphans.filter((o) => o.suggestedAction === 'assign-manual'),
    'archive-or-delete': orphans.filter((o) => o.suggestedAction === 'archive-or-delete'),
  };

  console.log('\nSummary:');
  console.table({
    'clean-pending (run backfill)': cleanPending.length,
    conflicts: conflicts,
    orphans: orphans.length,
    'inherit-from-parent': byAction['inherit-from-parent'].length,
    'assign-manual': byAction['assign-manual'].length,
    'archive-or-delete': byAction['archive-or-delete'].length,
  });

  if (cleanPending.length > 0) {
    console.log(`\n${cleanPending.length} tasks are assignable but not written — run:`);
    console.log('  npm run backfill:task-org -- --execute');
  }

  if (orphans.length > 0) {
    console.log('\nSample orphans (first 10):');
    console.table(
      orphans.slice(0, 10).map((o) => ({
        id: o.id.slice(0, 8) + '…',
        title: o.title.slice(0, 35),
        action: o.suggestedAction,
      })),
    );
  }

  if (!fs.existsSync(REPORT_DIR)) fs.mkdirSync(REPORT_DIR, { recursive: true });
  const file = path.join(REPORT_DIR, 'orphans.latest.json');
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        at: new Date().toISOString(),
        counts: { total, set, needsBackfill, cleanPending: cleanPending.length, conflicts, orphans: orphans.length },
        cleanPending,
        orphans,
      },
      null,
      2,
    ),
  );
  console.log(`\nFull report: ${file}`);

  console.log('\nNext steps:');
  if (cleanPending.length > 0) console.log('  npm run backfill:task-org -- --execute');
  if (byAction['inherit-from-parent'].length > 0)
    console.log('  npm run resolve:task-org -- --inherit-parent --execute');
  console.log('  npm run resolve:task-org -- --task-id <id> --org-id <org> --execute   # manual');
  console.log('  npm run shadow:task-org && npm run migration:status');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
