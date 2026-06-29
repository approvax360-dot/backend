/**
 * Manually resolve orphan tasks (explicit human decision — never auto-guessed).
 *
 * Actions:
 *   --inherit-parent     Copy organizationId from parent task (recurring children
 *                        whose parent already has org). Dry-run unless --execute.
 *   --task-id <id>       Assign one task (requires --org-id). Dry-run unless --execute.
 *   --bulk-unassigned    Assign every task still missing organizationId to --org-id
 *                        (explicit manual tenant decision — use after orphan review).
 *   --org-id <uuid>      Target organization.
 *
 * Usage:
 *   ts-node src/scripts/resolveTaskOrganizationId.ts --inherit-parent
 *   ts-node src/scripts/resolveTaskOrganizationId.ts --inherit-parent --execute
 *   ts-node src/scripts/resolveTaskOrganizationId.ts --task-id <id> --org-id <org> --execute
 */
import { PrismaClient } from '@prisma/client';
import { taskNeedsOrgBackfillWhere, taskRowHasOrg, fetchAllTasksNeedingOrgBackfill } from '../utils/taskOrgFilters';
import { deriveTaskOrganizationId } from '../utils/taskOrgDerivation';
import { RAW_TASK_SELECT, buildTaskOrgSources } from '../utils/taskOrgFetch';

const prisma = new PrismaClient({ log: ['error'] });
const args = process.argv.slice(2);
const EXECUTE = args.includes('--execute');
const INHERIT_PARENT = args.includes('--inherit-parent');
const BULK_UNASSIGNED = args.includes('--bulk-unassigned');

function getArg(name: string): string | null {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
}

const taskId = getArg('--task-id');
const orgId = getArg('--org-id');

/** Legacy tasks stored with MongoDB ObjectId _id (24 hex chars, no dashes). */
function isLegacyObjectId(id: string): boolean {
  return /^[a-f0-9]{24}$/i.test(id);
}

async function assignTaskOrg(taskId: string, organizationId: string): Promise<void> {
  if (isLegacyObjectId(taskId)) {
    // Prisma Task.update uses UUID semantics; ObjectId _id rows need a raw command.
    await prisma.$runCommandRaw({
      update: 'tasks',
      updates: [
        {
          q: { _id: { $oid: taskId } },
          u: { $set: { organizationId: organizationId } },
        },
      ],
    });
    return;
  }
  await prisma.task.update({ where: { id: taskId }, data: { organizationId } });
}

async function resolveInheritFromParent(): Promise<void> {
  const rows = await fetchAllTasksNeedingOrgBackfill(prisma, { ...RAW_TASK_SELECT, title: true });
  const orphans = rows.filter((r) => r.parentTaskId);

  let wouldUpdate = 0;
  let skipped = 0;

  for (const child of orphans) {
    const sources = await buildTaskOrgSources(prisma, [child], { resolveParents: true });
    const result = deriveTaskOrganizationId(sources.get(child.id)!);
    if (result.status !== 'orphan') {
      skipped++;
      continue;
    }

    const parent = await prisma.task.findUnique({
      where: { id: child.parentTaskId! },
      select: { id: true, organizationId: true, title: true },
    });
    if (!parent?.organizationId) {
      skipped++;
      continue;
    }

    wouldUpdate++;
    console.log(
      `${EXECUTE ? 'UPDATE' : 'WOULD'} ${child.id.slice(0, 8)}… "${child.title.slice(0, 35)}" ← parent org ${parent.organizationId.slice(0, 8)}…`,
    );

    if (EXECUTE) {
      await assignTaskOrg(child.id, parent.organizationId!);
    }
  }

  console.log('-'.repeat(50));
  console.log(`${EXECUTE ? 'Updated' : 'Would update'}: ${wouldUpdate} | Skipped: ${skipped}`);
}

async function resolveBulkUnassigned(): Promise<void> {
  if (!orgId) {
    console.error('Usage: --bulk-unassigned --org-id <organization-uuid> [--execute]');
    process.exit(1);
  }

  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true, name: true } });
  if (!org) {
    console.error(`Organization not found: ${orgId}`);
    process.exit(1);
  }

  const rows = await fetchAllTasksNeedingOrgBackfill(prisma, { ...RAW_TASK_SELECT, title: true });
  console.log(`${EXECUTE ? 'Assigning' : 'Would assign'} ${rows.length} tasks → ${org.name} (${orgId})\n`);

  let updated = 0;
  let failed = 0;
  for (const task of rows) {
    if (EXECUTE) {
      try {
        await assignTaskOrg(task.id, orgId);
        console.log(`  ✓ ${task.id}  "${task.title.slice(0, 40)}"`);
        updated++;
      } catch (err: any) {
        failed++;
        console.warn(`  ✗ ${task.id}  "${task.title.slice(0, 40)}" — ${err?.code ?? err?.message ?? err}`);
      }
    } else {
      console.log(`  ○ ${task.id}  "${task.title.slice(0, 40)}"`);
      updated++;
    }
  }

  console.log('-'.repeat(50));
  console.log(`${EXECUTE ? 'Updated' : 'Would update'}: ${updated} | Failed: ${failed} → ${org.name}`);
  if (!EXECUTE) console.log('Dry run — add --execute to apply.');
}

async function resolveManual(): Promise<void> {
  if (!taskId || !orgId) {
    console.error('Usage: --task-id <id> --org-id <organization-uuid> [--execute]');
    process.exit(1);
  }

  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true, name: true } });
  if (!org) {
    console.error(`Organization not found: ${orgId}`);
    process.exit(1);
  }

  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { ...RAW_TASK_SELECT, title: true },
  });
  if (!task) {
    console.error(`Task not found: ${taskId}`);
    process.exit(1);
  }
  if (taskRowHasOrg(task)) {
    console.error(`Task already has organizationId: ${task.organizationId}`);
    process.exit(1);
  }

  console.log(`${EXECUTE ? 'ASSIGN' : 'WOULD ASSIGN'} task "${task.title}" (${taskId})`);
  console.log(`  → organization: ${org.name} (${orgId})`);

  if (EXECUTE) {
    await assignTaskOrg(taskId, orgId);
    console.log('Done.');
  } else {
    console.log('Dry run — add --execute to apply.');
  }
}

async function main(): Promise<void> {
  console.log('='.repeat(70));
  console.log(`Track B — Resolve orphan tasks (${EXECUTE ? 'EXECUTE' : 'DRY RUN'})`);
  console.log('='.repeat(70));

  if (INHERIT_PARENT) {
    await resolveInheritFromParent();
    return;
  }
  if (BULK_UNASSIGNED) {
    await resolveBulkUnassigned();
    return;
  }
  if (taskId || orgId) {
    await resolveManual();
    return;
  }

  console.log('Specify --inherit-parent or --task-id + --org-id');
  console.log('Run `npm run migration:list-orphans` first to review orphans.');
  process.exit(1);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
