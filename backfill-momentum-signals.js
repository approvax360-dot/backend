/**
 * Backfill script to record Momentum signals for existing tasks
 * 
 * This script will:
 * 1. Find all tasks created since Momentum OS was set up
 * 2. Record TASK_CREATED signals for them
 * 3. Record CLEAR_CREATION signals for tasks with descriptions >= 40 chars
 * 4. Record other signals based on task status and history
 * 
 * Usage:
 *   node backfill-momentum-signals.js [--dry-run] [--since-date YYYY-MM-DD]
 */

require('dotenv').config();
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

const MomentumSignalTypes = {
  TASK_CREATED: 'task_created',
  CLEAR_CREATION: 'clear_creation',
  TASK_COMPLETED: 'task_completed',
  COMMENT_ADDED: 'comment_added',
  FAST_ACK: 'fast_ack',
  TASK_FORWARDED: 'task_forwarded',
  TASK_RESUBMITTED: 'task_resubmitted',
  DUE_DATE_REQUESTED: 'due_date_requested',
  DUE_DATE_APPROVED: 'due_date_approved',
};

async function recordSignal(input) {
  try {
    if (!prisma.momentumSignal) {
      console.warn('[Momentum] momentumSignal model not found');
      return false;
    }

    // Check if signal already exists
    const existing = await prisma.momentumSignal.findFirst({
      where: {
        userId: input.userId,
        signalType: input.signalType,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
      },
    });

    if (existing) {
      return false; // Signal already exists
    }

    await prisma.momentumSignal.create({
      data: {
        userId: input.userId,
        organizationId: input.organizationId ?? null,
        signalType: input.signalType,
        weight: input.weight ?? 1,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        metadata: input.metadata ? JSON.stringify(input.metadata) : undefined,
      },
    });
    return true;
  } catch (error) {
    console.error(`[Momentum] Failed to record signal:`, {
      signalType: input.signalType,
      sourceId: input.sourceId,
      error: error.message,
    });
    return false;
  }
}

async function backfillSignals(dryRun = false, sinceDate = null) {
  console.log('🔄 Momentum OS Signal Backfill\n');
  console.log('='.repeat(60));
  console.log(`Mode: ${dryRun ? 'DRY RUN (no changes will be made)' : 'LIVE (signals will be recorded)'}`);
  if (sinceDate) {
    console.log(`Since date: ${sinceDate}`);
  }
  console.log('='.repeat(60));

  try {
    // Parse since date
    const since = sinceDate ? new Date(sinceDate) : new Date('2026-01-01'); // Default to Jan 1, 2026

    // Get all tasks created since the date
    console.log('\n1️⃣ Fetching tasks...');
    const tasks = await prisma.task.findMany({
      where: {
        createdAt: {
          gte: since,
        },
      },
      include: {
        creator: {
          select: { id: true, organizationId: true },
        },
        assignee: {
          select: { id: true },
        },
        comments: {
          select: { id: true, userId: true, createdAt: true },
          orderBy: { createdAt: 'asc' },
        },
        activities: {
          select: { id: true, action: true, userId: true, createdAt: true, newValue: true, fieldName: true },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    console.log(`   Found ${tasks.length} tasks to process`);

    let stats = {
      taskCreated: 0,
      clearCreation: 0,
      taskCompleted: 0,
      comments: 0,
      fastAck: 0,
      skipped: 0,
      errors: 0,
    };

    console.log('\n2️⃣ Processing tasks...');
    for (const task of tasks) {
      const taskId = task.id;
      const userId = task.creatorId;
      const organizationId = task.creator?.organizationId || null;

      // Record TASK_CREATED signal
      if (!dryRun) {
        const created = await recordSignal({
          userId,
          organizationId,
          signalType: MomentumSignalTypes.TASK_CREATED,
          sourceType: 'task',
          sourceId: taskId,
          metadata: { approvalType: task.approvalType },
        });
        if (created) {
          stats.taskCreated++;
        } else {
          stats.skipped++;
        }
      } else {
        stats.taskCreated++;
      }

      // Record CLEAR_CREATION if description is >= 40 chars
      if (task.description && task.description.trim().length >= 40) {
        if (!dryRun) {
          const created = await recordSignal({
            userId,
            organizationId,
            signalType: MomentumSignalTypes.CLEAR_CREATION,
            sourceType: 'task',
            sourceId: taskId,
          });
          if (created) {
            stats.clearCreation++;
          }
        } else {
          stats.clearCreation++;
        }
      }

      // Record TASK_COMPLETED if task is completed
      if (task.status === 'completed' && task.completedAt) {
        if (!dryRun) {
          const created = await recordSignal({
            userId,
            organizationId,
            signalType: MomentumSignalTypes.TASK_COMPLETED,
            sourceType: 'task',
            sourceId: taskId,
          });
          if (created) {
            stats.taskCompleted++;
          }
        } else {
          stats.taskCompleted++;
        }
      }

      // Record FAST_ACK if task was started within 24 hours
      if (task.status === 'in_progress' || task.status === 'completed') {
        const startActivity = task.activities.find(
          a => a.fieldName === 'status' && a.newValue === 'in_progress'
        );
        if (startActivity) {
          const createdAt = new Date(task.createdAt);
          const startedAt = new Date(startActivity.createdAt);
          const hoursSinceCreation = (startedAt.getTime() - createdAt.getTime()) / (1000 * 60 * 60);
          
          if (!Number.isNaN(hoursSinceCreation) && hoursSinceCreation <= 24) {
            if (!dryRun) {
              const created = await recordSignal({
                userId: task.assigneeId || userId,
                organizationId,
                signalType: MomentumSignalTypes.FAST_ACK,
                sourceType: 'task',
                sourceId: taskId,
              });
              if (created) {
                stats.fastAck++;
              }
            } else {
              stats.fastAck++;
            }
          }
        }
      }

      // Record COMMENT_ADDED for each comment
      for (const comment of task.comments) {
        if (!dryRun) {
          const created = await recordSignal({
            userId: comment.userId,
            organizationId,
            signalType: MomentumSignalTypes.COMMENT_ADDED,
            sourceType: 'task',
            sourceId: taskId,
          });
          if (created) {
            stats.comments++;
          }
        } else {
          stats.comments++;
        }
      }

      // Progress indicator
      if (tasks.indexOf(task) % 10 === 0) {
        process.stdout.write(`   Processed ${tasks.indexOf(task) + 1}/${tasks.length} tasks...\r`);
      }
    }

    console.log(`\n   ✅ Processed ${tasks.length} tasks`);

    // Summary
    console.log('\n' + '='.repeat(60));
    console.log('📊 Backfill Summary:');
    console.log('='.repeat(60));
    console.log(`   TASK_CREATED signals: ${stats.taskCreated}`);
    console.log(`   CLEAR_CREATION signals: ${stats.clearCreation}`);
    console.log(`   TASK_COMPLETED signals: ${stats.taskCompleted}`);
    console.log(`   FAST_ACK signals: ${stats.fastAck}`);
    console.log(`   COMMENT_ADDED signals: ${stats.comments}`);
    console.log(`   Skipped (already exists): ${stats.skipped}`);
    console.log(`   Errors: ${stats.errors}`);

    if (dryRun) {
      console.log('\n⚠️  This was a DRY RUN. No signals were actually recorded.');
      console.log('   Run without --dry-run to actually record signals.');
    } else {
      console.log('\n✅ Backfill completed!');
    }

  } catch (error) {
    console.error('\n❌ Backfill failed:', error.message);
    if (process.env.NODE_ENV === 'development') {
      console.error(error.stack);
    }
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

// Parse command line arguments
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const sinceIndex = args.indexOf('--since-date');
const sinceDate = sinceIndex >= 0 && args[sinceIndex + 1] ? args[sinceIndex + 1] : null;

backfillSignals(dryRun, sinceDate).catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
