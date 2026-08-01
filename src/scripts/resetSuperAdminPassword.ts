import { PrismaClient } from '@prisma/client';
import { randomBytes } from 'crypto';
import { hashPassword } from '../utils/password';

const prisma = new PrismaClient();

async function resetSuperAdminPassword() {
  const emailArg = process.argv[2];
  const passwordArg = process.argv[3];

  const admins = await prisma.user.findMany({
    where: { isSuperAdmin: true },
    select: { id: true, email: true, name: true, active: true },
  });

  if (admins.length === 0) {
    console.error('No super admin account found. Run: npm run create-super-admin');
    process.exit(1);
  }

  console.log('Super admin account(s):');
  admins.forEach((a) => console.log(`  - ${a.email} (${a.name})${a.active ? '' : ' [inactive]'}`));
  console.log('');

  const target =
    emailArg != null
      ? admins.find((a) => a.email.toLowerCase() === emailArg.toLowerCase())
      : admins[0];

  if (!target) {
    console.error(`No super admin found with email: ${emailArg}`);
    process.exit(1);
  }

  const newPassword = passwordArg ?? `Temp-${randomBytes(6).toString('base64url')}!`;
  if (newPassword.length < 8) {
    console.error('Password must be at least 8 characters');
    process.exit(1);
  }

  const passwordHash = await hashPassword(newPassword);
  await prisma.user.update({
    where: { id: target.id },
    data: { password: passwordHash, active: true },
  });

  console.log('Password reset successfully.');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`Email:    ${target.email}`);
  console.log(`Password: ${newPassword}`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('Log in and change this password from your profile/settings.');
}

resetSuperAdminPassword()
  .catch((err) => {
    console.error('Failed:', err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
