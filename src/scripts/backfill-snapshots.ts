/**
 * Backfill daily execution snapshots for historical trend data.
 *
 * Usage:
 *   npx ts-node src/scripts/backfill-snapshots.ts [--days 90] [--dry-run]
 */
import { computeDailySnapshots } from '../jobs/snapshotJob';
import { subDays, startOfDay } from 'date-fns';

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const daysIdx = args.indexOf('--days');
  const days = daysIdx !== -1 && args[daysIdx + 1] ? parseInt(args[daysIdx + 1], 10) : 90;

  if (isNaN(days) || days < 1) {
    console.error('Invalid --days value. Must be a positive integer.');
    process.exit(1);
  }

  console.log(`\n📊 Backfill Daily Execution Snapshots`);
  console.log(`   Days: ${days}`);
  console.log(`   Dry run: ${dryRun}\n`);

  const today = startOfDay(new Date());
  let totalOrgs = 0;
  let totalDepts = 0;

  for (let i = days; i >= 1; i--) {
    const targetDate = subDays(today, i);
    const dateStr = targetDate.toISOString().split('T')[0];

    if (dryRun) {
      console.log(`  [DRY RUN] Would compute snapshot for ${dateStr}`);
      continue;
    }

    try {
      const result = await computeDailySnapshots(targetDate);
      totalOrgs += result.orgs;
      totalDepts += result.depts;
      console.log(`  ✓ ${dateStr} — ${result.orgs} orgs, ${result.depts} depts`);
    } catch (err) {
      console.error(`  ✗ ${dateStr} — failed:`, err);
    }
  }

  if (!dryRun) {
    console.log(`\n✅ Backfill complete: ${totalOrgs} org snapshots, ${totalDepts} dept snapshots across ${days} days.\n`);
  } else {
    console.log(`\n🔍 Dry run complete. No data written.\n`);
  }

  process.exit(0);
}

main().catch((err) => {
  console.error('Backfill failed:', err);
  process.exit(1);
});
