/**
 * MongoDB-specific filters for Task.organizationId during Track B migration.
 *
 * Prisma on MongoDB distinguishes three states:
 *   - field absent     → { organizationId: { isSet: false } }
 *   - field explicitly null → { organizationId: null }
 *   - field has value  → { organizationId: { isSet: true } }
 *
 * Legacy tasks created before B1 Expand have the field ABSENT (6706 rows in prod).
 * Querying only `{ organizationId: null }` matches zero of them — which is why
 * backfill/classification/child-backfill appeared to do nothing.
 */
import type { Prisma } from '@prisma/client';

/** Tasks that still need organizationId backfilled (unset OR explicit null). */
export function taskNeedsOrgBackfillWhere(): Prisma.TaskWhereInput {
  return {
    OR: [{ organizationId: null }, { organizationId: { isSet: false } }],
  };
}

/** Tasks that already carry an organizationId value. */
export function taskHasOrgWhere(): Prisma.TaskWhereInput {
  return {
    organizationId: { isSet: true },
    NOT: { organizationId: null },
  };
}

/** True when a row returned from a scalar select already has org assigned. */
export function taskRowHasOrg(row: { organizationId?: string | null }): boolean {
  return row.organizationId != null && row.organizationId !== '';
}

/** Same as taskNeedsOrgBackfillWhere, for child models with organizationId. */
export function childNeedsOrgBackfillWhere(): { OR: Array<Record<string, unknown>> } {
  return {
    OR: [{ organizationId: null }, { organizationId: { isSet: false } }],
  };
}

/** Count tasks still needing backfill. */
export async function countTasksNeedingOrgBackfill(prisma: { task: { count: (args: any) => Promise<number> } }): Promise<number> {
  return prisma.task.count({ where: taskNeedsOrgBackfillWhere() });
}

/** Count tasks with org already set. */
export async function countTasksWithOrg(prisma: { task: { count: (args: any) => Promise<number> } }): Promise<number> {
  return prisma.task.count({ where: taskHasOrgWhere() });
}

type ChildDelegate = {
  count: (args: { where: ReturnType<typeof childNeedsOrgBackfillWhere> }) => Promise<number>;
  findMany: (args: {
    where: ReturnType<typeof childNeedsOrgBackfillWhere>;
    orderBy: { id: 'asc' };
    skip?: number;
    take: number;
    select: { id: true };
  }) => Promise<Array<{ id: string }>>;
};

/** Count child rows still needing organizationId backfill. */
export async function countChildRowsNeedingOrgBackfill(delegate: ChildDelegate): Promise<number> {
  return delegate.count({ where: childNeedsOrgBackfillWhere() });
}

export type ChildRowNeedingOrg = { id: string; taskId: string | null };

type ChildRowDelegate = ChildDelegate & {
  findMany: (args: {
    where: ReturnType<typeof childNeedsOrgBackfillWhere>;
    orderBy: { id: 'asc' };
    skip?: number;
    take: number;
    select: { id: true; taskId: true };
  }) => Promise<ChildRowNeedingOrg[]>;
};

/**
 * Snapshot child rows needing org backfill (read-only pass).
 *
 * Do NOT use `id: { gt: cursor }` while updating inline — rows left null
 * (parent-null) stay in the filter and get re-scanned forever. Snapshot once,
 * then process each row exactly once.
 *
 * Returns `{ id, taskId }` in one pass — do not re-fetch by id; legacy MongoDB
 * ObjectId _id rows are invisible to Prisma `findUnique` / `id: { in: [...] }`.
 */
export async function fetchChildRowsNeedingOrgBackfill(
  delegate: ChildRowDelegate,
  opts: { batchSize?: number; onBatch?: (fetched: number, total: number) => void } = {},
): Promise<ChildRowNeedingOrg[]> {
  const where = childNeedsOrgBackfillWhere();
  const total = await delegate.count({ where });
  if (total === 0) return [];

  const batchSize = opts.batchSize ?? 500;
  const rows: ChildRowNeedingOrg[] = [];
  let skip = 0;

  while (skip < total) {
    const batch = await delegate.findMany({
      where,
      orderBy: { id: 'asc' },
      skip,
      take: batchSize,
      select: { id: true, taskId: true },
    });
    if (batch.length === 0) break;
    rows.push(...batch);
    skip += batch.length;
    opts.onBatch?.(rows.length, total);
    if (batch.length < batchSize) break;
  }
  return rows;
}

/**
 * Fetch every task still needing org backfill.
 *
 * Do NOT use `id: { gt: cursor }` keyset pagination on MongoDB UUID _id values —
 * matching rows are sparse in lexicographic order, so the cursor sweep never
 * terminates and re-scans the id space (the 44-row batch / 90k+ orphan bug).
 * With a known count, one bounded query (or skip/take over that count) is correct.
 */
export async function fetchAllTasksNeedingOrgBackfill(
  prisma: { task: { count: (args: any) => Promise<number>; findMany: (args: any) => Promise<any[]> } },
  select: Prisma.TaskSelect,
  opts: { batchSize?: number; onBatch?: (n: number, total: number) => void } = {},
): Promise<any[]> {
  const total = await countTasksNeedingOrgBackfill(prisma);
  if (total === 0) return [];

  const batchSize = opts.batchSize ?? 500;
  const out: any[] = [];
  let skip = 0;

  while (skip < total) {
    const batch = await prisma.task.findMany({
      where: taskNeedsOrgBackfillWhere(),
      orderBy: { id: 'asc' },
      skip,
      take: batchSize,
      select,
    });
    if (batch.length === 0) break;
    out.push(...batch);
    skip += batch.length;
    opts.onBatch?.(out.length, total);
    if (batch.length < batchSize) break;
  }
  return out;
}
