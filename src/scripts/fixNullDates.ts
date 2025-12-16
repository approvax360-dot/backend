import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function fixNullDates() {
  try {
    console.log('Starting migration to fix null dates...\n');

    // Fix Document records with null updatedAt
    console.log('1. Fixing Document records with null updatedAt...');
    const allDocuments = await prisma.document.findMany({
      select: {
        id: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    const documentsToFix = allDocuments.filter(doc => !doc.updatedAt);
    console.log(`Found ${documentsToFix.length} documents with null updatedAt`);

    let fixedCount = 0;
    for (const doc of documentsToFix) {
      try {
        await prisma.document.update({
          where: { id: doc.id },
          data: {
            updatedAt: doc.createdAt || new Date(),
          },
        });
        fixedCount++;
        if (fixedCount % 10 === 0) {
          console.log(`  Fixed ${fixedCount} documents...`);
        }
      } catch (error: any) {
        console.error(`  Error fixing document ${doc.id}:`, error.message);
      }
    }
    console.log(`✅ Fixed ${fixedCount} documents\n`);

    // Fix DocumentParticipant records with null invitedAt
    console.log('2. Fixing DocumentParticipant records with null invitedAt...');
    const allParticipants = await prisma.documentParticipant.findMany({
      select: {
        id: true,
        createdAt: true,
        invitedAt: true,
      },
    });

    const participantsToFix = allParticipants.filter(p => !p.invitedAt);
    console.log(`Found ${participantsToFix.length} participants with null invitedAt`);

    fixedCount = 0;
    for (const participant of participantsToFix) {
      try {
        await prisma.documentParticipant.update({
          where: { id: participant.id },
          data: {
            invitedAt: participant.createdAt || new Date(),
          },
        });
        fixedCount++;
        if (fixedCount % 10 === 0) {
          console.log(`  Fixed ${fixedCount} participants...`);
        }
      } catch (error: any) {
        console.error(`  Error fixing participant ${participant.id}:`, error.message);
      }
    }
    console.log(`✅ Fixed ${fixedCount} participants\n`);

    // Fix DocumentParticipant records with null updatedAt
    console.log('3. Fixing DocumentParticipant records with null updatedAt...');
    // Refetch with updatedAt
    const allParticipantsWithUpdated = await prisma.documentParticipant.findMany({
      select: {
        id: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    const participantsUpdatedNull = allParticipantsWithUpdated.filter(p => !p.updatedAt);
    console.log(`Found ${participantsUpdatedNull.length} participants with null updatedAt`);

    fixedCount = 0;
    for (const participant of participantsUpdatedNull) {
      try {
        await prisma.documentParticipant.update({
          where: { id: participant.id },
          data: {
            updatedAt: participant.createdAt || new Date(),
          },
        });
        fixedCount++;
        if (fixedCount % 10 === 0) {
          console.log(`  Fixed ${fixedCount} participants...`);
        }
      } catch (error: any) {
        console.error(`  Error fixing participant ${participant.id}:`, error.message);
      }
    }
    console.log(`✅ Fixed ${fixedCount} participants\n`);

    console.log('\n✅ Migration completed successfully!');
  } catch (error) {
    console.error('❌ Error during migration:', error);
    throw error;
  } finally {
    await prisma.$disconnect();
  }
}

fixNullDates()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });

