import { PrismaClient } from '@prisma/client';
import { signAuthToken } from '../utils/jwt';
import { parseOrgSessionPolicies } from '../utils/orgSessionSettings';

const prisma = new PrismaClient();

async function main() {
  const admin = await prisma.user.findFirst({
    where: { isSuperAdmin: true },
    select: { id: true, email: true, role: true, organizationId: true, tokenVersion: true },
  });
  if (!admin) {
    console.log('No super admin found');
    return;
  }
  console.log('Super admin:', admin.email, 'tokenVersion:', admin.tokenVersion);

  const user = await prisma.user.findUnique({
    where: { id: admin.id },
    select: {
      id: true,
      role: true,
      organizationId: true,
      tokenVersion: true,
      organization: { select: { settings: true } },
    },
  });
  console.log('issueToken select OK:', !!user);

  const policies = parseOrgSessionPolicies(user?.organization?.settings ?? null);
  const expiresInSeconds =
    policies.absoluteMaxMinutes != null ? policies.absoluteMaxMinutes * 60 : undefined;
  console.log('policies:', policies, 'expiresInSeconds:', expiresInSeconds);

  const token = signAuthToken(
    {
      userId: user!.id,
      role: user!.role,
      organizationId: user!.organizationId || undefined,
      tv: user!.tokenVersion ?? 0,
    },
    expiresInSeconds != null ? { expiresIn: expiresInSeconds } : undefined
  );
  console.log('token issued, length:', token.length);

  await prisma.user.update({
    where: { id: admin.id },
    data: { lastActivityAt: new Date(), tokenVersion: admin.tokenVersion ?? 0 },
  });
  console.log('lastActivityAt update OK');
}

main()
  .catch((e) => {
    console.error('DIAG FAILED:', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
