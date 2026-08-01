import dotenv from 'dotenv';
dotenv.config();

import prisma from '../database';
import { uploadFileToCloudinary } from '../utils/cloudinary';
import { findLocalUploadFile, getUploadRootCandidates, isCloudinaryUrl } from '../utils/attachmentDelivery';

const dryRun = process.argv.includes('--dry-run');

type Row = { id: string; storedPath: string; label: string };

type Outcome = 'migrated' | 'pending' | 'missing' | 'failed';

interface Report {
  outcome: Outcome;
  row: Row;
  detail?: string;
}

async function processRow(
  row: Row,
  persist: (secureUrl: string) => Promise<void>
): Promise<Report> {
  const localPath = findLocalUploadFile(row.storedPath);

  if (!localPath) {
    return { outcome: 'missing', row };
  }

  if (dryRun) {
    return { outcome: 'pending', row, detail: localPath };
  }

  try {
    const result = await uploadFileToCloudinary(localPath);
    await persist(result.secure_url);
    return { outcome: 'migrated', row, detail: result.secure_url };
  } catch (error: any) {
    return { outcome: 'failed', row, detail: error.message };
  }
}

async function migrateAttachments() {
  console.log(
    dryRun
      ? '🔍 Auditing attachments that still point at local storage...\n'
      : '🚀 Starting attachment migration to Cloudinary...\n'
  );
  console.log(`Uploads roots probed:\n  ${getUploadRootCandidates().join('\n  ')}\n`);

  const reports: Report[] = [];

  try {
    const taskAttachments = await prisma.attachment.findMany();
    const legacyTaskAttachments = taskAttachments.filter((a) => !isCloudinaryUrl(a.filepath));
    console.log(
      `Task attachments: ${taskAttachments.length} total, ${legacyTaskAttachments.length} still local`
    );

    for (const attachment of legacyTaskAttachments) {
      const report = await processRow(
        { id: attachment.id, storedPath: attachment.filepath, label: attachment.filename },
        async (secureUrl) => {
          await prisma.attachment.update({
            where: { id: attachment.id },
            data: { filepath: secureUrl },
          });
        }
      );
      reports.push(report);
      logReport(report);
    }

    const subtaskAttachments = await prisma.subtaskAttachment.findMany();
    const legacySubtaskAttachments = subtaskAttachments.filter((a) => !isCloudinaryUrl(a.fileUrl));
    console.log(
      `\nSubtask attachments: ${subtaskAttachments.length} total, ${legacySubtaskAttachments.length} still local`
    );

    for (const attachment of legacySubtaskAttachments) {
      const report = await processRow(
        { id: attachment.id, storedPath: attachment.fileUrl, label: attachment.fileName },
        async (secureUrl) => {
          await prisma.subtaskAttachment.update({
            where: { id: attachment.id },
            data: { fileUrl: secureUrl },
          });
        }
      );
      reports.push(report);
      logReport(report);
    }

    printSummary(reports);
  } catch (error: any) {
    console.error('Fatal error during migration:', error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

function logReport({ outcome, row, detail }: Report) {
  switch (outcome) {
    case 'migrated':
      console.log(`✅ Migrated: ${row.label} -> ${detail}`);
      break;
    case 'pending':
      console.log(`📦 Ready to migrate: ${row.label} (${detail})`);
      break;
    case 'missing':
      console.log(`⚠️  File gone from disk: ${row.label} (${row.storedPath}) [id ${row.id}]`);
      break;
    case 'failed':
      console.error(`❌ Failed: ${row.label} [id ${row.id}] — ${detail}`);
      break;
  }
}

function printSummary(reports: Report[]) {
  const count = (outcome: Outcome) => reports.filter((r) => r.outcome === outcome).length;
  const missing = reports.filter((r) => r.outcome === 'missing');

  console.log('\n' + '='.repeat(60));
  console.log(dryRun ? '📊 Audit summary' : '📊 Migration summary');
  if (dryRun) {
    console.log(`📦 Migratable (file present on disk): ${count('pending')}`);
  } else {
    console.log(`✅ Migrated: ${count('migrated')}`);
    console.log(`❌ Failed: ${count('failed')}`);
  }
  console.log(`⚠️  Unrecoverable (file gone from disk): ${missing.length}`);

  if (missing.length > 0) {
    console.log('\nThese attachments have no file left to upload and must be re-attached by a user:');
    missing.forEach(({ row }) => console.log(`  - ${row.label} [id ${row.id}] ${row.storedPath}`));
  }

  console.log(dryRun ? '\n✨ Audit complete (no changes written).' : '\n✨ Migration complete.');
}

migrateAttachments();
