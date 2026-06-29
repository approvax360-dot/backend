/**
 * Track B — Phase B5: Offline shadow-read certification (all organizations).
 *
 * Read-only. For every organization, builds the LEGACY tenant boundary (the OR
 * across creator/assignee/department/project org + the creatorId IN [org users]
 * clause that taskListQuery uses) and the NEW boundary (Task.organizationId ===
 * org) and diffs the full task id sets. This certifies the tenant boundary
 * itself, independent of pagination, RBAC or status filters.
 *
 * Interpreting the diff:
 *   - onlyInOld  → rows the lenient legacy OR exposed to this org but the new
 *                  equality drops. The classic case: a CONFLICT row where
 *                  creator.org === thisOrg but the row was backfilled to the
 *                  project's org (or vice-versa). These are release note #1.
 *   - onlyInNew  → rows the new column claims for this org that legacy scoping
 *                  never surfaced. Should be ~empty; investigate if not.
 *
 * A clean run (every org: onlyInOld = onlyInNew = []) is the "No mismatch
 * remaining" checkbox in B5.
 *
 * Usage:
 *   ts-node src/scripts/shadowReadTaskOrg.ts
 *   ts-node src/scripts/shadowReadTaskOrg.ts --org <organizationId>
 */
import { PrismaClient } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';

const prisma = new PrismaClient({ log: ['error'] });
const args = process.argv.slice(2);
const ONLY_ORG = (() => {
  const i = args.indexOf('--org');
  return i >= 0 ? args[i + 1] : null;
})();

const REPORT_DIR = path.resolve(__dirname, '../../reports');
const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-');

interface OrgDiff {
  organizationId: string;
  organizationName: string;
  oldCount: number;
  newCount: number;
  onlyInOld: string[];
  onlyInNew: string[];
  matched: boolean;
}

async function legacyTaskIdsForOrg(orgId: string): Promise<Set<string>> {
  // Mirror of utils/organizationFilter.buildTaskOrganizationFilter +
  // taskListQuery's creatorId IN [org users] clause — the legacy tenant boundary.
  const orgUsers = await prisma.user.findMany({ where: { organizationId: orgId }, select: { id: true } });
  const orgUserIds = orgUsers.map((u) => u.id);

  const rows = await prisma.task.findMany({
    where: {
      AND: [
        {
          OR: [
            { creator: { organizationId: orgId } },
            { assignee: { organizationId: orgId } },
            { department: { organizationId: orgId } },
            { project: { organizationId: orgId } },
          ],
        },
        { creatorId: { in: orgUserIds } },
      ],
    },
    select: { id: true },
  });
  return new Set(rows.map((r) => r.id));
}

async function newTaskIdsForOrg(orgId: string): Promise<Set<string>> {
  const rows = await prisma.task.findMany({ where: { organizationId: orgId }, select: { id: true } });
  return new Set(rows.map((r) => r.id));
}

async function main(): Promise<void> {
  console.log('='.repeat(70));
  console.log('Track B / B5 — offline shadow-read certification (read-only)');
  console.log('='.repeat(70));

  const orgs = ONLY_ORG
    ? await prisma.organization.findMany({ where: { id: ONLY_ORG }, select: { id: true, name: true } })
    : await prisma.organization.findMany({ select: { id: true, name: true } });

  const diffs: OrgDiff[] = [];
  let mismatchedOrgs = 0;

  for (const org of orgs) {
    const [oldSet, newSet] = await Promise.all([legacyTaskIdsForOrg(org.id), newTaskIdsForOrg(org.id)]);
    const onlyInOld = [...oldSet].filter((id) => !newSet.has(id));
    const onlyInNew = [...newSet].filter((id) => !oldSet.has(id));
    const matched = onlyInOld.length === 0 && onlyInNew.length === 0;
    if (!matched) mismatchedOrgs++;

    diffs.push({
      organizationId: org.id,
      organizationName: org.name,
      oldCount: oldSet.size,
      newCount: newSet.size,
      onlyInOld,
      onlyInNew,
      matched,
    });

    const tag = matched ? 'MATCH' : 'DIFF ';
    console.log(
      `  [${tag}] ${org.name} (${org.id}) old=${oldSet.size} new=${newSet.size} onlyInOld=${onlyInOld.length} onlyInNew=${onlyInNew.length}`,
    );
  }

  if (!fs.existsSync(REPORT_DIR)) fs.mkdirSync(REPORT_DIR, { recursive: true });
  const file = path.join(REPORT_DIR, `shadow-read-task-org.${RUN_ID}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify(
      { runId: RUN_ID, finishedAt: new Date().toISOString(), orgsChecked: orgs.length, mismatchedOrgs, diffs },
      null,
      2,
    ),
  );

  console.log('-'.repeat(70));
  console.log(`Orgs checked: ${orgs.length} | mismatched: ${mismatchedOrgs}`);
  console.log(`Shadow-read report: ${file}`);
  if (mismatchedOrgs === 0) {
    console.log('\nNo mismatch remaining — B5 boundary certified.');
  } else {
    console.log('\n⚠ Mismatches present. Resolve conflict/orphan rows (B3 reports) before flipping the B6 flag.');
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error('Shadow read failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
