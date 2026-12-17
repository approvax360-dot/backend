import prisma from '../../database';
import {
  ESTIMATED_MS_PER_EMAIL,
  SEND_CONCURRENCY,
  parseSections,
} from './mailPackageDefaults';
import { buildUserDigest, digestToHtml, loadOrgSnapshot } from './morningDigestService';
import { ymdInZone, zonedParts } from './mailTime';
import { isMailerConfigured, sendMail } from './mailTransport';
import { seedMorningMailPackages } from './seedMailPackages';
import { filterUsersByAudience, parseAudienceMode, parseAudienceUserIds } from './mailAudience';

let running = false;

async function mapPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>) {
  let i = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx]);
    }
  });
  await Promise.all(workers);
}

export function estimateSendWindow(poolSize: number, sendHour: number, sendMinute: number, timezone: string) {
  const ms = Math.max(0, poolSize) * ESTIMATED_MS_PER_EMAIL / SEND_CONCURRENCY;
  const seconds = Math.ceil(ms / 1000);
  const startMinutes = sendHour * 60 + sendMinute;
  const endTotal = startMinutes * 60 + seconds;
  const endHour = Math.floor(endTotal / 3600) % 24;
  const endMinute = Math.floor((endTotal % 3600) / 60);
  return {
    poolSize,
    estimatedSeconds: seconds,
    estimatedLabel:
      seconds < 60 ? `about ${seconds}s` : `about ${Math.ceil(seconds / 60)} min`,
    startLocal: `${String(sendHour).padStart(2, '0')}:${String(sendMinute).padStart(2, '0')}`,
    estimatedFinishLocal: `${String(endHour).padStart(2, '0')}:${String(endMinute).padStart(2, '0')}`,
    timezone,
    mailerReady: isMailerConfigured(),
  };
}

export async function getMailPoolSize(
  organizationId: string,
  audience?: { audienceMode?: string | null; audienceUserIds?: string | null },
): Promise<number> {
  const users = await prisma.user.findMany({
    where: { organizationId, active: true },
    select: { id: true },
  });
  if (!audience) return users.length;
  return filterUsersByAudience(
    users,
    parseAudienceMode(audience.audienceMode),
    parseAudienceUserIds(audience.audienceUserIds),
  ).length;
}

export async function runMailPackage(packageId: string, opts?: { force?: boolean }): Promise<{
  sendDate: string;
  sent: number;
  skipped: number;
  errors: number;
  poolSize: number;
}> {
  const pkg = await prisma.mailPackage.findUnique({ where: { id: packageId } });
  if (!pkg) throw new Error('Package not found');

  const sendDate = ymdInZone(new Date(), pkg.timezone);
  const existing = await prisma.mailPackageRun.findUnique({
    where: { packageId_sendDate: { packageId, sendDate } },
  });
  if (existing?.status === 'completed' && !opts?.force) {
    return {
      sendDate,
      sent: existing.sentCount,
      skipped: existing.skippedCount,
      errors: existing.errorCount,
      poolSize: existing.poolSize,
    };
  }

  const run = existing
    ? await prisma.mailPackageRun.update({
        where: { id: existing.id },
        data: { status: 'running', startedAt: new Date(), finishedAt: null, errorMessage: null },
      })
    : await prisma.mailPackageRun.create({
        data: {
          packageId,
          organizationId: pkg.organizationId,
          sendDate,
          status: 'running',
        },
      });

  let sent = 0;
  let skipped = 0;
  let errors = 0;

  try {
    const snapshot = await loadOrgSnapshot(pkg.organizationId, pkg.timezone);
    const sections = parseSections(pkg.sections);
    const scoped = filterUsersByAudience(
      snapshot.users,
      parseAudienceMode(pkg.audienceMode),
      parseAudienceUserIds(pkg.audienceUserIds),
    );
    const pool = scoped.filter((u) => !!u.email);
    await prisma.mailPackageRun.update({
      where: { id: run.id },
      data: { poolSize: pool.length },
    });

    await mapPool(pool, SEND_CONCURRENCY, async (user) => {
      const already = await prisma.mailPackageSendLog.findUnique({
        where: {
          packageId_userId_sendDate: { packageId, userId: user.id, sendDate },
        },
      });
      if (already && already.status === 'sent' && !opts?.force) {
        skipped += 1;
        return;
      }

      const digest = buildUserDigest(snapshot, user, sections, pkg.timezone);
      if (digest.empty) {
        skipped += 1;
        await prisma.mailPackageSendLog.upsert({
          where: { packageId_userId_sendDate: { packageId, userId: user.id, sendDate } },
          create: { packageId, userId: user.id, sendDate, status: 'skipped_empty' },
          update: { status: 'skipped_empty' },
        });
        return;
      }

      if (!isMailerConfigured()) {
        skipped += 1;
        await prisma.mailPackageSendLog.upsert({
          where: { packageId_userId_sendDate: { packageId, userId: user.id, sendDate } },
          create: { packageId, userId: user.id, sendDate, status: 'skipped_no_mailer' },
          update: { status: 'skipped_no_mailer' },
        });
        return;
      }

      const result = await sendMail({
        to: user.email,
        subject: digest.subject,
        html: digestToHtml(digest),
        fromEmail: pkg.fromEmail,
      });
      if (result.ok) {
        sent += 1;
        await prisma.mailPackageSendLog.upsert({
          where: { packageId_userId_sendDate: { packageId, userId: user.id, sendDate } },
          create: { packageId, userId: user.id, sendDate, status: 'sent' },
          update: { status: 'sent' },
        });
      } else {
        errors += 1;
        await prisma.mailPackageSendLog.upsert({
          where: { packageId_userId_sendDate: { packageId, userId: user.id, sendDate } },
          create: { packageId, userId: user.id, sendDate, status: 'error' },
          update: { status: 'error' },
        });
        console.error('[MailPackage] send failed', user.email, result.error);
      }
    });

    await prisma.mailPackageRun.update({
      where: { id: run.id },
      data: {
        status: 'completed',
        sentCount: sent,
        skippedCount: skipped,
        errorCount: errors,
        finishedAt: new Date(),
      },
    });
  } catch (e: any) {
    await prisma.mailPackageRun.update({
      where: { id: run.id },
      data: {
        status: 'failed',
        errorMessage: e?.message || 'Run failed',
        sentCount: sent,
        skippedCount: skipped,
        errorCount: errors,
        finishedAt: new Date(),
      },
    });
    throw e;
  }

  return { sendDate, sent, skipped, errors, poolSize: (await prisma.mailPackageRun.findUnique({ where: { id: run.id } }))?.poolSize || 0 };
}

/** Send this package to one admin inbox for testing. Does not mark the daily send as done. */
export async function sendMailPackageTest(
  packageId: string,
  user: { id: string; name: string; email: string },
): Promise<{ ok: boolean; empty: boolean; to: string; error?: string }> {
  const pkg = await prisma.mailPackage.findUnique({ where: { id: packageId } });
  if (!pkg) throw new Error('Package not found');
  if (!user.email) return { ok: false, empty: true, to: '', error: 'Your account has no email address' };
  if (!isMailerConfigured()) return { ok: false, empty: true, to: user.email, error: 'Mailer not configured' };

  const snapshot = await loadOrgSnapshot(pkg.organizationId, pkg.timezone);
  const me = snapshot.users.find((u) => u.id === user.id) || user;
  const digest = buildUserDigest(snapshot, me, parseSections(pkg.sections), pkg.timezone);
  const result = await sendMail({
    to: user.email,
    subject: `[Test] ${digest.subject}`,
    html: digestToHtml(digest, { test: true }),
    fromEmail: pkg.fromEmail,
  });
  return { ok: result.ok, empty: digest.empty, to: user.email, error: result.error };
}

export async function tickMailPackages(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await seedMorningMailPackages();
    const packages = await prisma.mailPackage.findMany({ where: { enabled: true } });
    const now = new Date();
    for (const pkg of packages) {
      const parts = zonedParts(now, pkg.timezone);
      const nowMin = parts.hour * 60 + parts.minute;
      const sendMin = pkg.sendHour * 60 + pkg.sendMinute;
      if (nowMin < sendMin) continue;
      const sendDate = ymdInZone(now, pkg.timezone);
      const run = await prisma.mailPackageRun.findUnique({
        where: { packageId_sendDate: { packageId: pkg.id, sendDate } },
      });
      if (run?.status === 'completed' || run?.status === 'running') continue;
      console.log(`[MailPackage] Starting ${pkg.name} for ${pkg.organizationId} (${sendDate})`);
      try {
        const result = await runMailPackage(pkg.id);
        console.log(
          `[MailPackage] ${pkg.name} done — sent ${result.sent}, skipped ${result.skipped}, errors ${result.errors}`,
        );
      } catch (e) {
        console.error(`[MailPackage] ${pkg.name} failed`, e);
      }
    }
  } finally {
    running = false;
  }
}
