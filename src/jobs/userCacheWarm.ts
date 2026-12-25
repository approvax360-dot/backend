import prisma from '../database';
import { moduleReadCache } from '../information/cache/tabCache';
import { waitingOnCacheKey } from '../information/providers/task/taskReadCache';
import { countPendingApprovalBucket } from '../services/approvalBucketCount';
import { buildWaitingOnItems } from '../services/waitingOnService';

const ACTIVE_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;
const CONCURRENCY = 2;

let running = false;

/**
 * Pre-loads the per-user reads people hit first after login (waiting-on list,
 * approval badge) for everyone active in the last week. Entries already in the
 * cache are returned as-is, so this only fills what a restart emptied.
 * Callers should wrap this in runOnHeavyPool.
 */
export async function warmActiveUserCaches(reason: string): Promise<void> {
  if (running) return;
  running = true;
  const started = Date.now();
  let warmed = 0;
  let failed = 0;
  try {
    const users = await prisma.user.findMany({
      where: { active: true, lastActivityAt: { gte: new Date(Date.now() - ACTIVE_WITHIN_MS) } },
      select: { id: true, organizationId: true },
    });

    let next = 0;
    const worker = async () => {
      while (next < users.length) {
        const user = users[next++];
        try {
          await moduleReadCache.getOrLoad(
            waitingOnCacheKey(user.organizationId, user.id),
            () => buildWaitingOnItems(user.id),
            { route: 'waiting-on', orgId: user.organizationId },
          );
          await countPendingApprovalBucket(user.id, user.organizationId);
          warmed++;
        } catch {
          failed++;
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    console.log(
      `[user-warm] ${reason} users=${users.length} warmed=${warmed} failed=${failed} in ${Date.now() - started}ms`,
    );
  } finally {
    running = false;
  }
}
