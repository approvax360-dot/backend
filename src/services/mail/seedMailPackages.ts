import prisma from '../../database';
import { DEFAULT_MORNING_SECTIONS, MORNING_PACKAGE_SLUG } from './mailPackageDefaults';
import { defaultFromEmail, resolveFromEmail } from './mailSenders';

/** Create the default Morning package for every org that does not already have it. */
export async function seedMorningMailPackages(): Promise<number> {
  const orgs = await prisma.organization.findMany({ select: { id: true } });
  let created = 0;
  const defaultFrom = resolveFromEmail(defaultFromEmail());
  const existingPkgs = await prisma.mailPackage.findMany({
    select: { id: true, fromEmail: true, audienceMode: true, slug: true },
  });
  for (const pkg of existingPkgs) {
    const data: { fromEmail?: string; audienceMode?: string } = {};
    if (!pkg.fromEmail) data.fromEmail = defaultFrom;
    if (!pkg.audienceMode) data.audienceMode = 'all';
    if (Object.keys(data).length) {
      await prisma.mailPackage.update({ where: { id: pkg.id }, data });
    }
  }
  for (const org of orgs) {
    const existing = await prisma.mailPackage.findUnique({
      where: { organizationId_slug: { organizationId: org.id, slug: MORNING_PACKAGE_SLUG } },
      select: { id: true, fromEmail: true },
    });
    if (existing) {
      if (!existing.fromEmail) {
        await prisma.mailPackage.update({
          where: { id: existing.id },
          data: { fromEmail: resolveFromEmail(defaultFromEmail()) },
        });
      }
      continue;
    }
    await prisma.mailPackage.create({
      data: {
        organizationId: org.id,
        name: 'Morning package',
        slug: MORNING_PACKAGE_SLUG,
        description:
          'Daily digest: new yesterday, in progress, pending, approaching, due today, overdue, resubmission, approvals.',
        enabled: true,
        timezone: 'Asia/Kolkata',
        sendHour: 8,
        sendMinute: 30,
        sections: JSON.stringify(DEFAULT_MORNING_SECTIONS),
        fromEmail: resolveFromEmail(defaultFromEmail()),
        audienceMode: 'all',
        audienceUserIds: '[]',
        isSystem: true,
      },
    });
    created += 1;
  }
  return created;
}
