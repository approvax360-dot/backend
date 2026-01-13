import dotenv from 'dotenv';
dotenv.config();

import prisma from '../database';
import { uploadFileToCloudinary } from '../utils/cloudinary';
import path from 'path';
import fs from 'fs/promises';

async function migrateAttachments() {
  console.log('🚀 Starting attachment migration to Cloudinary...\n');

  try {
    // Get all task attachments
    const taskAttachments = await prisma.attachment.findMany({
      where: {
        filepath: {
          not: {
            startsWith: 'https://', // Skip already migrated files
          },
        },
      },
    });

    console.log(`Found ${taskAttachments.length} task attachments to migrate`);

    let successCount = 0;
    let errorCount = 0;
    const errors: Array<{ id: string; error: string }> = [];

    for (const attachment of taskAttachments) {
      try {
        // Construct full file path
        const filePath = path.join(process.cwd(), attachment.filepath.replace(/^\//, ''));
        
        // Check if file exists
        try {
          await fs.access(filePath);
        } catch {
          console.log(`⚠️  File not found: ${filePath} (Attachment ID: ${attachment.id})`);
          errorCount++;
          errors.push({ id: attachment.id, error: 'File not found on disk' });
          continue;
        }

        // Upload to Cloudinary
        console.log(`📤 Uploading: ${attachment.filename}...`);
        const result = await uploadFileToCloudinary(filePath);

        // Update database with Cloudinary URL
        await prisma.attachment.update({
          where: { id: attachment.id },
          data: {
            filepath: result.secure_url, // Store Cloudinary URL in filepath
          },
        });

        successCount++;
        console.log(`✅ Migrated: ${attachment.filename} -> ${result.secure_url}`);

        // Optional: Delete local file after successful upload
        // await fs.unlink(filePath);
      } catch (error: any) {
        console.error(`❌ Error migrating attachment ${attachment.id}:`, error.message);
        errorCount++;
        errors.push({ id: attachment.id, error: error.message });
      }
    }

    // Migrate subtask attachments
    const subtaskAttachments = await prisma.subtaskAttachment.findMany({
      where: {
        fileUrl: {
          not: {
            startsWith: 'https://', // Skip already migrated files
          },
        },
      },
    });

    console.log(`\nFound ${subtaskAttachments.length} subtask attachments to migrate`);

    for (const attachment of subtaskAttachments) {
      try {
        const filePath = path.join(process.cwd(), attachment.fileUrl.replace(/^\//, ''));
        
        try {
          await fs.access(filePath);
        } catch {
          console.log(`⚠️  File not found: ${filePath} (Attachment ID: ${attachment.id})`);
          errorCount++;
          errors.push({ id: attachment.id, error: 'File not found on disk' });
          continue;
        }

        console.log(`📤 Uploading: ${attachment.fileName}...`);
        const result = await uploadFileToCloudinary(filePath);

        await prisma.subtaskAttachment.update({
          where: { id: attachment.id },
          data: {
            fileUrl: result.secure_url,
          },
        });

        successCount++;
        console.log(`✅ Migrated: ${attachment.fileName} -> ${result.secure_url}`);
      } catch (error: any) {
        console.error(`❌ Error migrating subtask attachment ${attachment.id}:`, error.message);
        errorCount++;
        errors.push({ id: attachment.id, error: error.message });
      }
    }

    // Summary
    console.log('\n' + '='.repeat(50));
    console.log('📊 Migration Summary:');
    console.log(`✅ Successfully migrated: ${successCount}`);
    console.log(`❌ Errors: ${errorCount}`);
    
    if (errors.length > 0) {
      console.log('\n❌ Errors:');
      errors.forEach(({ id, error }) => {
        console.log(`  - Attachment ${id}: ${error}`);
      });
    }

    console.log('\n✨ Migration completed!');
  } catch (error: any) {
    console.error('Fatal error during migration:', error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

// Run migration
migrateAttachments();



