/**
 * Backfill personal execution snapshots for historical rhythm data.
 *
 * Usage:
 *   npx ts-node src/scripts/backfill-personal-snapshots.ts [--days 30] [--dry-run]
 */
import { computePersonalSnapshots } from '../jobs/personalSnapshotJob';
import { subDays, startOfDay } from 'date-fns';

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const daysIdx = args.indexOf('--days');
  const days = daysIdx !== -1 && args[daysIdx + 1] ? parseInt(args[daysIdx + 1], 10) : 30;

  if (isNaN(days) || days < 1) {
    console.error('Invalid --days value. Must be a positive integer.');
    process.exit(1);
  }

  console.log(`\n--- Backfill Personal Execution Snapshots ---`);
  console.log(`   Days: ${days}`);
  console.log(`   Dry run: ${dryRun}\n`);

  const today = startOfDay(new Date());
  let totalUsers = 0;

  for (let i = days; i >= 1; i--) {
    const targetDate = subDays(today, i);
    const dateStr = targetDate.toISOString().split('T')[0];

    if (dryRun) {
      console.log(`  [DRY RUN] Would compute personal snapshots for ${dateStr}`);
      continue;
    }

    try {
      const count = await computePersonalSnapshots(targetDate);
      totalUsers += count;
      console.log(`  Done ${dateStr} — ${count} users`);
    } catch (err) {
      console.error(`  Failed ${dateStr}:`, err);
    }
  }

  if (!dryRun) {
    console.log(`\nBackfill complete: ${totalUsers} user-day snapshots across ${days} days.\n`);
  } else {
    console.log(`\nDry run complete. No data written.\n`);
  }

  process.exit(0);
}

main().catch((err) => {
  console.error('Backfill failed:', err);
  process.exit(1);
});
