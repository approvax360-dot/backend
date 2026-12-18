import { Response } from 'express';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';
import {
  buildGmailConnectUrl,
  disconnectGmail,
  frontendUrl,
  gmailScopes,
  handleGmailCallback,
  isGmailConfigured,
  sendViaUserGmail,
} from '../services/gmail/gmailService';
import {
  getGmailConnection,
  hasGmailPermission,
  listGmailLogs,
  listGmailPermittedUserIds,
  setGmailPermittedUserIds,
} from '../services/gmail/gmailStore';

const isAdmin = (req: AuthRequest) => req.user?.role === 'admin' || !!req.user?.isSuperAdmin;

const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const getGmailStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  const user = req.user!;
  const permitted = hasGmailPermission(user.organizationId, user.userId);
  const connection = permitted ? getGmailConnection(user.userId) : null;
  res.json({
    configured: isGmailConfigured(),
    permitted,
    canManage: isAdmin(req),
    connected: !!connection,
    status: connection?.status || null,
    email: connection?.email || null,
    connectedAt: connection?.connectedAt || null,
    scopes: connection?.scopes || [],
    requestedScopes: gmailScopes(),
    logs: permitted ? listGmailLogs(user.userId).slice(0, 20) : [],
  });
};

export const getGmailConnectUrl = async (req: AuthRequest, res: Response): Promise<void> => {
  const user = req.user!;
  if (!isGmailConfigured()) {
    res.status(503).json({ error: 'Gmail integration is not configured on this server' });
    return;
  }
  if (!hasGmailPermission(user.organizationId, user.userId)) {
    res.status(403).json({ error: 'Gmail access has not been granted to you' });
    return;
  }
  res.json({ url: buildGmailConnectUrl(user.userId) });
};

export const gmailOAuthCallback = async (req: AuthRequest, res: Response): Promise<void> => {
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  const back = (ok: boolean, error?: string) => {
    const params = new URLSearchParams({ tab: 'gmail', gmail: ok ? 'connected' : 'error' });
    if (error) params.set('reason', error.slice(0, 120));
    res.redirect(`${frontendUrl()}/infodesk?${params.toString()}`);
  };
  if (!code || !state) {
    back(false, typeof req.query.error === 'string' ? req.query.error : 'missing_params');
    return;
  }
  const result = await handleGmailCallback(code, state);
  back(result.ok, result.error);
};

export const disconnectGmailAccount = async (req: AuthRequest, res: Response): Promise<void> => {
  await disconnectGmail(req.user!.userId);
  res.json({ ok: true });
};

export const sendGmailTest = async (req: AuthRequest, res: Response): Promise<void> => {
  const user = req.user!;
  if (!hasGmailPermission(user.organizationId, user.userId)) {
    res.status(403).json({ error: 'Gmail access has not been granted to you' });
    return;
  }
  const to = String(req.body?.to || '').trim();
  const subject = String(req.body?.subject || '').trim() || 'Test mail from ApprovaX';
  const body = String(req.body?.body || '').trim() || 'Your Gmail is connected to ApprovaX.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    res.status(400).json({ error: 'Enter a valid recipient email' });
    return;
  }
  const result = await sendViaUserGmail(user.userId, {
    to,
    subject,
    html: `<div style="font-family:Arial,sans-serif;white-space:pre-wrap">${escapeHtml(body)}</div>`,
    trigger: 'manual',
    fromName: user.name,
  });
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json({ ok: true, from: result.from });
};

export const listGmailPermissions = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!isAdmin(req)) {
    res.status(403).json({ error: 'Only admins can manage Gmail access' });
    return;
  }
  const organizationId = req.user!.organizationId;
  if (!organizationId) {
    res.json({ users: [], permittedUserIds: [] });
    return;
  }
  const users = await prisma.user.findMany({
    where: { organizationId },
    select: { id: true, name: true, email: true, role: true },
    orderBy: { name: 'asc' },
  });
  const permittedUserIds = listGmailPermittedUserIds(organizationId);
  res.json({
    users: users.map((u) => ({
      ...u,
      permitted: permittedUserIds.includes(u.id),
      connectedEmail: getGmailConnection(u.id)?.email || null,
    })),
    permittedUserIds,
  });
};

export const updateGmailPermissions = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!isAdmin(req)) {
    res.status(403).json({ error: 'Only admins can manage Gmail access' });
    return;
  }
  const organizationId = req.user!.organizationId;
  if (!organizationId) {
    res.status(400).json({ error: 'No organization in context' });
    return;
  }
  const requested: string[] = Array.isArray(req.body?.userIds) ? req.body.userIds.map(String) : [];
  const valid = await prisma.user.findMany({
    where: { organizationId, id: { in: requested } },
    select: { id: true },
  });
  const validIds = valid.map((u) => u.id);
  const previous = listGmailPermittedUserIds(organizationId);
  const saved = setGmailPermittedUserIds(organizationId, validIds);
  for (const revoked of previous.filter((id) => !saved.includes(id))) {
    await disconnectGmail(revoked);
  }
  res.json({ permittedUserIds: saved });
};
