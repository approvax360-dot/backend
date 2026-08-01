/**
 * Repair parent recurring tasks that never fired (broken schedule / inactive flag).
 *
 * Usage:
 *   npx ts-node src/scripts/repairRecurringTasks.ts              # repair all
 *   npx ts-node src/scripts/repairRecurringTasks.ts --dry-run      # preview only
 *   npx ts-node src/scripts/repairRecurringTasks.ts <taskId>       # single task
 *   npx ts-node src/scripts/repairRecurringTasks.ts <taskId> --dry-run
 */

import { repairBrokenRecurringTasks } from '../services/recurringTaskService';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const taskId = args.find((a) => a !== '--dry-run');

async function main() {
  console.log(`\n🔧 Recurring task repair${dryRun ? ' (DRY RUN)' : ''}${taskId ? ` — task ${taskId}` : ' — all candidates'}\n`);

  try {
    const result = await repairBrokenRecurringTasks({ dryRun, taskId });

    console.log('Summary');
    console.log('─'.repeat(50));
    console.log(`Scanned:           ${result.scanned}`);
    console.log(`Repaired:          ${result.repaired}`);
    console.log(`Skipped:           ${result.skipped}`);
    console.log(`Instances created: ${result.instancesCreated}`);
    console.log('─'.repeat(50));

    for (const d of result.details) {
      const created = d.instancesCreated != null ? ` | +${d.instancesCreated} instance(s)` : '';
      const next = d.nextRecurrenceDate ? ` | next: ${d.nextRecurrenceDate.slice(0, 10)}` : '';
      console.log(`[${d.action.toUpperCase()}] ${d.title}`);
      console.log(`  ${d.taskId}${d.reason ? ` — ${d.reason}` : ''}${created}${next}`);
    }

    if (dryRun) {
      console.log('\nDry run only — re-run without --dry-run to apply.');
    }
  } catch (error) {
    console.error('\nRepair stopped early (safe to re-run — already-created instances are skipped):', error);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
