import { Response } from 'express';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';
import {
  DEFAULT_MORNING_SECTIONS,
  MAIL_SECTION_KEYS,
  MAIL_SECTION_LABELS,
  MORNING_PACKAGE_SLUG,
  parseSections,
} from '../services/mail/mailPackageDefaults';
import {
  estimateSendWindow,
  getMailPoolSize,
  runMailPackage,
  sendMailPackageTest,
} from '../services/mail/mailPackageRunner';
import {
  parseAudienceMode,
  parseAudienceUserIds,
  serializeAudienceUserIds,
} from '../services/mail/mailAudience';
import { buildUserDigest, loadOrgSnapshot } from '../services/mail/morningDigestService';
import { seedMorningMailPackages } from '../services/mail/seedMailPackages';
import {
  isAllowedFromEmail,
  listMailSenders,
  resolveFromEmail,
} from '../services/mail/mailSenders';

function isAdmin(req: AuthRequest): boolean {
  return req.user?.role === 'admin' || !!req.user?.isSuperAdmin;
}

function orgId(req: AuthRequest): string | null {
  return req.user?.organizationId || req.organizationId || null;
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48) || `package-${Date.now()}`;
}

function serialize(pkg: {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  enabled: boolean;
  timezone: string;
  sendHour: number;
  sendMinute: number;
  sections: string;
  fromEmail?: string | null;
  audienceMode?: string | null;
  audienceUserIds?: string | null;
  isSystem: boolean;
  updatedAt: Date;
}) {
  const audienceMode = parseAudienceMode(pkg.audienceMode);
  return {
    ...pkg,
    fromEmail: resolveFromEmail(pkg.fromEmail),
    sections: parseSections(pkg.sections),
    audienceMode,
    audienceUserIds: audienceMode === 'selected' ? parseAudienceUserIds(pkg.audienceUserIds) : [],
  };
}

async function orgUsers(organizationId: string) {
  return prisma.user.findMany({
    where: { organizationId, active: true },
    select: { id: true, name: true, email: true, role: true },
    orderBy: { name: 'asc' },
  });
}

function readAudience(body: any, fallbackMode = 'all', fallbackIds: string[] = []) {
  const audienceMode = body?.audienceMode !== undefined ? parseAudienceMode(body.audienceMode) : parseAudienceMode(fallbackMode);
  const audienceUserIds =
    body?.audienceUserIds !== undefined ? parseAudienceUserIds(body.audienceUserIds) : parseAudienceUserIds(fallbackIds);
  if (audienceMode === 'selected' && audienceUserIds.length === 0) {
    return { error: 'Select at least one user for this package' as const };
  }
  return { audienceMode, audienceUserIds };
}

export const listMailPackages = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    try {
      await seedMorningMailPackages();
    } catch (seedErr) {
      console.error('listMailPackages seed failed', seedErr);
    }
    const packages = await prisma.mailPackage.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'asc' },
    });
    const users = await orgUsers(organizationId);
    const poolSize = users.length;
    res.json({
      packages: packages.map(serialize),
      sectionLabels: MAIL_SECTION_LABELS,
      sectionKeys: MAIL_SECTION_KEYS,
      senders: listMailSenders(),
      users,
      poolSize,
    });
  } catch (e) {
    console.error('listMailPackages', e);
    res.status(500).json({ error: 'Failed to list mail packages' });
  }
};

export const createMailPackage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    const { name, description, enabled, timezone, sendHour, sendMinute, sections, fromEmail } = req.body || {};
    if (!name || typeof name !== 'string') {
      res.status(400).json({ error: 'Name is required' });
      return;
    }
    if (fromEmail !== undefined && !isAllowedFromEmail(fromEmail)) {
      res.status(400).json({ error: 'Choose a from-email from the configured sender list' });
      return;
    }
    const audience = readAudience(req.body, 'all', []);
    if ('error' in audience) {
      res.status(400).json({ error: audience.error });
      return;
    }
    const users = await orgUsers(organizationId);
    const allowed = new Set(users.map((u) => u.id));
    const scopedIds = audience.audienceUserIds.filter((id) => allowed.has(id));
    if (audience.audienceMode === 'selected' && scopedIds.length === 0) {
      res.status(400).json({ error: 'Select at least one active user in this organisation' });
      return;
    }
    let slug = slugify(name);
    const clash = await prisma.mailPackage.findUnique({
      where: { organizationId_slug: { organizationId, slug } },
    });
    if (clash) slug = `${slug}-${Date.now().toString(36)}`;

    const created = await prisma.mailPackage.create({
      data: {
        organizationId,
        name: name.trim(),
        slug,
        description: description || null,
        enabled: enabled !== false,
        timezone: timezone || 'Asia/Kolkata',
        sendHour: Number.isFinite(Number(sendHour)) ? Math.min(23, Math.max(0, Number(sendHour))) : 8,
        sendMinute: Number.isFinite(Number(sendMinute)) ? Math.min(59, Math.max(0, Number(sendMinute))) : 30,
        sections: JSON.stringify(Array.isArray(sections) ? sections : DEFAULT_MORNING_SECTIONS),
        fromEmail: resolveFromEmail(fromEmail),
        audienceMode: audience.audienceMode,
        audienceUserIds: serializeAudienceUserIds(audience.audienceMode === 'selected' ? scopedIds : []),
        isSystem: false,
      },
    });
    res.status(201).json(serialize(created));
  } catch (e) {
    console.error('createMailPackage', e);
    res.status(500).json({ error: 'Failed to create mail package' });
  }
};

export const updateMailPackage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const organizationId = orgId(req);
    const pkg = await prisma.mailPackage.findUnique({ where: { id: req.params.id } });
    if (!pkg || pkg.organizationId !== organizationId) {
      res.status(404).json({ error: 'Package not found' });
      return;
    }
    const { name, description, enabled, timezone, sendHour, sendMinute, sections, fromEmail } = req.body || {};
    if (fromEmail !== undefined && !isAllowedFromEmail(fromEmail)) {
      res.status(400).json({ error: 'Choose a from-email from the configured sender list' });
      return;
    }
    let audiencePatch: { audienceMode?: string; audienceUserIds?: string } = {};
    if (req.body?.audienceMode !== undefined || req.body?.audienceUserIds !== undefined) {
      const audience = readAudience(req.body, pkg.audienceMode, parseAudienceUserIds(pkg.audienceUserIds));
      if ('error' in audience) {
        res.status(400).json({ error: audience.error });
        return;
      }
      const users = await orgUsers(organizationId as string);
      const allowed = new Set(users.map((u) => u.id));
      const scopedIds = audience.audienceUserIds.filter((id) => allowed.has(id));
      if (audience.audienceMode === 'selected' && scopedIds.length === 0) {
        res.status(400).json({ error: 'Select at least one active user in this organisation' });
        return;
      }
      audiencePatch = {
        audienceMode: audience.audienceMode,
        audienceUserIds: serializeAudienceUserIds(audience.audienceMode === 'selected' ? scopedIds : []),
      };
    }
    const updated = await prisma.mailPackage.update({
      where: { id: pkg.id },
      data: {
        ...(name !== undefined ? { name: String(name).trim() } : {}),
        ...(description !== undefined ? { description: description ? String(description) : null } : {}),
        ...(enabled !== undefined ? { enabled: Boolean(enabled) } : {}),
        ...(timezone !== undefined ? { timezone: String(timezone) } : {}),
        ...(sendHour !== undefined
          ? { sendHour: Math.min(23, Math.max(0, Number(sendHour))) }
          : {}),
        ...(sendMinute !== undefined
          ? { sendMinute: Math.min(59, Math.max(0, Number(sendMinute))) }
          : {}),
        ...(sections !== undefined
          ? { sections: JSON.stringify(Array.isArray(sections) ? sections : parseSections(pkg.sections)) }
          : {}),
        ...(fromEmail !== undefined ? { fromEmail: resolveFromEmail(fromEmail) } : {}),
        ...audiencePatch,
      },
    });
    res.json(serialize(updated));
  } catch (e) {
    console.error('updateMailPackage', e);
    res.status(500).json({ error: 'Failed to update mail package' });
  }
};

export const deleteMailPackage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const organizationId = orgId(req);
    const pkg = await prisma.mailPackage.findUnique({ where: { id: req.params.id } });
    if (!pkg || pkg.organizationId !== organizationId) {
      res.status(404).json({ error: 'Package not found' });
      return;
    }
    await prisma.mailPackage.delete({ where: { id: pkg.id } });
    res.json({ ok: true });
  } catch (e) {
    console.error('deleteMailPackage', e);
    res.status(500).json({ error: 'Failed to delete mail package' });
  }
};

export const getMailPackageEstimate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    const pkg = req.params.id
      ? await prisma.mailPackage.findUnique({ where: { id: req.params.id } })
      : await prisma.mailPackage.findUnique({
          where: { organizationId_slug: { organizationId, slug: MORNING_PACKAGE_SLUG } },
        });
    if (!pkg || pkg.organizationId !== organizationId) {
      res.status(404).json({ error: 'Package not found' });
      return;
    }
    const poolSize = await getMailPoolSize(organizationId, pkg);
    res.json({
      packageId: pkg.id,
      audienceMode: parseAudienceMode(pkg.audienceMode),
      ...estimateSendWindow(poolSize, pkg.sendHour, pkg.sendMinute, pkg.timezone),
    });
  } catch (e) {
    console.error('getMailPackageEstimate', e);
    res.status(500).json({ error: 'Failed to estimate send window' });
  }
};

export const previewMailPackage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const organizationId = orgId(req);
    const pkg = await prisma.mailPackage.findUnique({ where: { id: req.params.id } });
    if (!pkg || pkg.organizationId !== organizationId) {
      res.status(404).json({ error: 'Package not found' });
      return;
    }
    const snapshot = await loadOrgSnapshot(pkg.organizationId, pkg.timezone);
    const me = snapshot.users.find((u) => u.id === req.user!.userId) || {
      id: req.user!.userId,
      name: req.user!.name,
      email: req.user!.email,
    };
    const digest = buildUserDigest(snapshot, me, parseSections(pkg.sections), pkg.timezone);
    res.json(digest);
  } catch (e) {
    console.error('previewMailPackage', e);
    res.status(500).json({ error: 'Failed to preview package' });
  }
};

export const sendMailPackageNow = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const organizationId = orgId(req);
    const pkg = await prisma.mailPackage.findUnique({ where: { id: req.params.id } });
    if (!pkg || pkg.organizationId !== organizationId) {
      res.status(404).json({ error: 'Package not found' });
      return;
    }
    const result = await runMailPackage(pkg.id, { force: true });
    res.json(result);
  } catch (e: any) {
    console.error('sendMailPackageNow', e);
    res.status(500).json({ error: e?.message || 'Failed to send package' });
  }
};

export const sendMailPackageTestNow = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const organizationId = orgId(req);
    const pkg = await prisma.mailPackage.findUnique({ where: { id: req.params.id } });
    if (!pkg || pkg.organizationId !== organizationId) {
      res.status(404).json({ error: 'Package not found' });
      return;
    }
    const result = await sendMailPackageTest(pkg.id, {
      id: req.user!.userId,
      name: req.user!.name,
      email: req.user!.email,
    });
    if (!result.ok) {
      res.status(502).json({ error: result.error || 'Test send failed' });
      return;
    }
    res.json(result);
  } catch (e: any) {
    console.error('sendMailPackageTestNow', e);
    res.status(500).json({ error: e?.message || 'Failed to send test' });
  }
};
