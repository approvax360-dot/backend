import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient({
  log: ['error'], // Only log errors, disable query logging
});

export default prisma;

// Graceful shutdown
process.on('beforeExit', async () => {
  await prisma.$disconnect();
});
