import prisma from '../database';

/**
 * Nightly snapshot of snag points waiting on each user, stored on the user row.
 * Mail and UI read these numbers; nothing counts snags on a request path.
 *
 *  - toFix:    awaiting_denage / clarification, assigned denager
 *  - toVerify: awaiting_verify (approver, else creator) and awaiting_creator_final (creator)
 */
const TO_FIX = ['awaiting_denage', 'clarification'];

export async function refreshSnagDailyCounts(): Promise<{ users: number }> {
  const [fixRows, verifyRows, finalRows] = await Promise.all([
    prisma.snagItem.groupBy({
      by: ['denagerId'],
      where: { status: { in: TO_FIX } },
      _count: { _all: true },
    }),
    prisma.snagItem.groupBy({
      by: ['approverId', 'createdById'],
      where: { status: 'awaiting_verify' },
      _count: { _all: true },
    }),
    prisma.snagItem.groupBy({
      by: ['createdById'],
      where: { status: 'awaiting_creator_final' },
      _count: { _all: true },
    }),
  ]);

  const counts = new Map<string, { toFix: number; toVerify: number }>();
  const bump = (userId: string | null | undefined, key: 'toFix' | 'toVerify', n: number) => {
    if (!userId) return;
    const c = counts.get(userId) ?? { toFix: 0, toVerify: 0 };
    c[key] += n;
    counts.set(userId, c);
  };
  for (const r of fixRows) bump(r.denagerId, 'toFix', r._count._all);
  for (const r of verifyRows) bump(r.approverId || r.createdById, 'toVerify', r._count._all);
  for (const r of finalRows) bump(r.createdById, 'toVerify', r._count._all);

  const at = new Date();
  await prisma.user.updateMany({
    where: { OR: [{ snagToFix: { gt: 0 } }, { snagToVerify: { gt: 0 } }] },
    data: { snagToFix: 0, snagToVerify: 0, snagCountsAt: at },
  });

  const entries = [...counts.entries()];
  for (let i = 0; i < entries.length; i += 50) {
    await Promise.all(
      entries.slice(i, i + 50).map(([id, c]) =>
        prisma.user
          .update({ where: { id }, data: { snagToFix: c.toFix, snagToVerify: c.toVerify, snagCountsAt: at } })
          .catch(() => undefined),
      ),
    );
  }
  return { users: entries.length };
}

/** First boot after deploy: fill the numbers once in the background if they were never computed. */
export async function ensureSnagDailyCounts(): Promise<void> {
  const any = await prisma.user.findFirst({ where: { snagCountsAt: { not: null } }, select: { id: true } });
  if (any) return;
  const res = await refreshSnagDailyCounts();
  console.log(`[SnagCounts] Initial fill — ${res.users} user(s) with snag points`);
}
