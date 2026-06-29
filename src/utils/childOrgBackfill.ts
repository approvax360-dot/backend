/**
 * Helpers for child-row organizationId backfill (Track B).
 * Handles legacy MongoDB ObjectId _id rows that Prisma cannot update by id.
 */
import type { PrismaClient } from '@prisma/client';

/** Legacy rows stored with MongoDB ObjectId _id (24 hex chars, no dashes). */
export function isLegacyObjectId(id: string): boolean {
  return /^[a-f0-9]{24}$/i.test(id);
}

function mongoIdString(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && '$oid' in raw) return String((raw as { $oid: string }).$oid);
  return String(raw);
}

function isTransientDbError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /server selection timeout|TransientTransactionError|No such host|forcibly closed|ECONNRESET|ETIMEDOUT|ENOTFOUND|network|timed out|error 10054|error 11001/i.test(
    msg,
  );
}

/** Retry Atlas / network blips during long backfill runs. */
export async function withDbRetry<T>(fn: () => Promise<T>, label = 'db'): Promise<T> {
  const maxAttempts = 8;
  let delayMs = 3000;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt === maxAttempts || !isTransientDbError(err)) throw err;
      const brief = err instanceof Error ? err.message.slice(0, 140) : String(err);
      console.warn(`  [retry ${attempt}/${maxAttempts - 1}] ${label} — ${brief}; waiting ${delayMs}ms`);
      await new Promise((r) => setTimeout(r, delayMs));
      delayMs = Math.min(delayMs * 2, 60_000);
    }
  }
  throw new Error('withDbRetry: unreachable');
}

/** Resolve parent task organizationId for UUID and legacy ObjectId task ids. */
export async function fetchTaskOrgsByIds(
  prisma: PrismaClient,
  taskIds: string[],
): Promise<Map<string, string | null>> {
  const map = new Map<string, string | null>();
  if (taskIds.length === 0) return map;

  const uuids = taskIds.filter((id) => !isLegacyObjectId(id));
  const oids = taskIds.filter((id) => isLegacyObjectId(id));

  if (uuids.length > 0) {
    const tasks = await withDbRetry(
      () =>
        prisma.task.findMany({
          where: { id: { in: uuids } },
          select: { id: true, organizationId: true },
        }),
      'fetch task orgs (uuid)',
    );
    for (const t of tasks) map.set(t.id, t.organizationId ?? null);
  }

  const CHUNK = 100;
  for (let i = 0; i < oids.length; i += CHUNK) {
    const chunk = oids.slice(i, i + CHUNK);
    const result: any = await withDbRetry(
      () =>
        prisma.$runCommandRaw({
          find: 'tasks',
          filter: { _id: { $in: chunk.map((id) => ({ $oid: id })) } },
          projection: { organizationId: 1 },
        }),
      'fetch task orgs (objectid)',
    );
    const batch: any[] = result?.cursor?.firstBatch ?? [];
    for (const doc of batch) {
      map.set(mongoIdString(doc._id), doc.organizationId ?? null);
    }
  }

  for (const id of taskIds) {
    if (!map.has(id)) map.set(id, null);
  }
  return map;
}

type ChildDelegate = {
  updateMany: (args: { where: { id: { in: string[] } }; data: { organizationId: string } }) => Promise<unknown>;
};

/**
 * Set organizationId on many child rows — grouped updateMany for UUID ids,
 * batched raw Mongo updates for legacy ObjectId ids.
 */
export async function assignChildOrganizationIdsBatch(
  prisma: PrismaClient,
  collection: string,
  delegate: ChildDelegate,
  rows: Array<{ id: string; organizationId: string }>,
): Promise<void> {
  if (rows.length === 0) return;

  const idsByOrg = new Map<string, string[]>();
  const oidRows: Array<{ id: string; organizationId: string }> = [];

  for (const r of rows) {
    if (isLegacyObjectId(r.id)) oidRows.push(r);
    else {
      const list = idsByOrg.get(r.organizationId) ?? [];
      list.push(r.id);
      idsByOrg.set(r.organizationId, list);
    }
  }

  for (const [organizationId, ids] of idsByOrg) {
    await withDbRetry(
      () => delegate.updateMany({ where: { id: { in: ids } }, data: { organizationId } }),
      `updateMany ${collection}`,
    );
  }

  const RAW_CHUNK = 100;
  for (let i = 0; i < oidRows.length; i += RAW_CHUNK) {
    const chunk = oidRows.slice(i, i + RAW_CHUNK);
    await withDbRetry(
      () =>
        prisma.$runCommandRaw({
          update: collection,
          updates: chunk.map((r) => ({
            q: { _id: { $oid: r.id } },
            u: { $set: { organizationId: r.organizationId } },
          })),
        }),
      `raw update ${collection}`,
    );
  }
}
