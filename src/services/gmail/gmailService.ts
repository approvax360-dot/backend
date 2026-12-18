import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import { google } from 'googleapis';
import { decryptToken, encryptToken, isTokenCryptoConfigured } from '../../utils/tokenCrypto';
import {
  appendGmailLog,
  getGmailConnection,
  hasGmailPermission,
  removeGmailConnection,
  saveGmailConnection,
  updateGmailConnection,
} from './gmailStore';

const STATE_PURPOSE = 'gmail_oauth';
const STATE_TTL_SEC = 600;

export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

export function gmailScopes(): string[] {
  const fromEnv = String(process.env.GMAIL_SCOPES || '')
    .split(/[\s,]+/)
    .map((scope) => scope.trim())
    .filter(Boolean);
  const scopes = fromEnv.length ? fromEnv : [GMAIL_SEND_SCOPE, GMAIL_READONLY_SCOPE];
  return [...new Set(['openid', 'https://www.googleapis.com/auth/userinfo.email', ...scopes])];
}

function redirectUri(): string {
  if (process.env.GMAIL_OAUTH_REDIRECT_URI) return process.env.GMAIL_OAUTH_REDIRECT_URI;
  const api = (process.env.PUBLIC_API_URL || `http://localhost:${process.env.PORT || 3001}`).replace(/\/$/, '');
  return `${api}/api/gmail/callback`;
}

export function frontendUrl(): string {
  return (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '');
}

export function isGmailConfigured(): boolean {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && isTokenCryptoConfigured());
}

function buildOAuth2() {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error('Google OAuth is not configured');
  return new google.auth.OAuth2(clientId, clientSecret, redirectUri());
}

function jwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) throw new Error('JWT_SECRET required for Gmail OAuth state');
  return secret;
}

export function buildGmailConnectUrl(userId: string): string {
  const state = jwt.sign({ userId, purpose: STATE_PURPOSE }, jwtSecret(), { expiresIn: STATE_TTL_SEC });
  return buildOAuth2().generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: true,
    scope: gmailScopes(),
    state,
  });
}

function verifyState(state: string): string | null {
  try {
    const decoded = jwt.verify(state, jwtSecret()) as jwt.JwtPayload & { userId?: string; purpose?: string };
    if (decoded?.purpose !== STATE_PURPOSE || typeof decoded.userId !== 'string') return null;
    return decoded.userId;
  } catch {
    return null;
  }
}

export async function handleGmailCallback(code: string, state: string): Promise<{ ok: boolean; error?: string }> {
  const userId = verifyState(state);
  if (!userId) return { ok: false, error: 'invalid_state' };
  try {
    const oauth2 = buildOAuth2();
    const { tokens } = await oauth2.getToken(code);
    if (!tokens.access_token) return { ok: false, error: 'no_access_token' };
    oauth2.setCredentials(tokens);
    const me = await google.oauth2({ version: 'v2', auth: oauth2 }).userinfo.get();
    const email = me.data.email || '';
    if (!email) return { ok: false, error: 'no_email' };
    const existing = getGmailConnection(userId);
    const refreshToken = tokens.refresh_token
      ? encryptToken(tokens.refresh_token)
      : existing?.refreshTokenEnc || null;
    saveGmailConnection(userId, {
      email,
      accessTokenEnc: encryptToken(tokens.access_token),
      refreshTokenEnc: refreshToken,
      tokenExpiresAt: tokens.expiry_date || null,
      scopes: String(tokens.scope || '').split(/\s+/).filter(Boolean),
      status: 'active',
      connectedAt: new Date().toISOString(),
    });
    return { ok: true };
  } catch (error: any) {
    console.error('[gmail] callback', error);
    return { ok: false, error: error?.message || 'oauth_failed' };
  }
}

export async function disconnectGmail(userId: string) {
  const connection = getGmailConnection(userId);
  if (!connection) return;
  try {
    const oauth2 = buildOAuth2();
    oauth2.setCredentials({
      access_token: decryptToken(connection.accessTokenEnc),
      refresh_token: connection.refreshTokenEnc ? decryptToken(connection.refreshTokenEnc) : undefined,
    });
    await oauth2.revokeCredentials();
  } catch {
    /* best-effort revoke */
  }
  removeGmailConnection(userId);
}

function authedClient(userId: string) {
  const connection = getGmailConnection(userId);
  if (!connection || connection.status !== 'active') return null;
  const oauth2 = buildOAuth2();
  oauth2.setCredentials({
    access_token: decryptToken(connection.accessTokenEnc),
    refresh_token: connection.refreshTokenEnc ? decryptToken(connection.refreshTokenEnc) : undefined,
    expiry_date: connection.tokenExpiresAt || undefined,
  });
  oauth2.on('tokens', (tokens) => {
    if (!tokens.access_token) return;
    updateGmailConnection(userId, {
      accessTokenEnc: encryptToken(tokens.access_token),
      tokenExpiresAt: tokens.expiry_date || null,
    });
  });
  return { oauth2, connection };
}

function encodeHeader(value: string) {
  return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function wrapBase64(value: string) {
  return value.replace(/.{1,76}/g, '$&\r\n').trim();
}

function buildRawMessage(opts: {
  from: string;
  to: string;
  subject: string;
  html: string;
  attachments?: { filename: string; path: string }[];
}) {
  const files = (opts.attachments || []).filter((file) => file?.path && fs.existsSync(file.path));
  const headers = [
    `From: ${opts.from}`,
    `To: ${opts.to}`,
    `Subject: ${encodeHeader(opts.subject)}`,
    'MIME-Version: 1.0',
  ];
  const htmlPart = [
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(Buffer.from(opts.html, 'utf8').toString('base64')),
  ].join('\r\n');

  let message: string;
  if (!files.length) {
    message = [...headers, htmlPart].join('\r\n');
  } else {
    const boundary = `approvax_${Date.now().toString(36)}`;
    const parts = [`--${boundary}\r\n${htmlPart}`];
    for (const file of files) {
      const name = encodeHeader(file.filename || path.basename(file.path));
      parts.push([
        `--${boundary}`,
        `Content-Type: application/octet-stream; name="${name}"`,
        'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="${name}"`,
        '',
        wrapBase64(fs.readFileSync(file.path).toString('base64')),
      ].join('\r\n'));
    }
    message = [
      ...headers,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      parts.join('\r\n'),
      `--${boundary}--`,
    ].join('\r\n');
  }
  return Buffer.from(message, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function canSendViaGmail(organizationId: string | null | undefined, userId: string | null | undefined): boolean {
  if (!userId || !isGmailConfigured()) return false;
  if (!hasGmailPermission(organizationId, userId)) return false;
  const connection = getGmailConnection(userId);
  return !!connection && connection.status === 'active';
}

export async function sendViaUserGmail(
  userId: string,
  opts: {
    to: string;
    subject: string;
    html: string;
    attachments?: { filename: string; path: string }[];
    trigger: string;
    fromName?: string;
  },
): Promise<{ ok: boolean; error?: string; from?: string }> {
  const client = authedClient(userId);
  if (!client) return { ok: false, error: 'Gmail is not connected' };
  const from = opts.fromName ? `${encodeHeader(opts.fromName)} <${client.connection.email}>` : client.connection.email;
  try {
    const raw = buildRawMessage({ from, to: opts.to, subject: opts.subject, html: opts.html, attachments: opts.attachments });
    await google.gmail({ version: 'v1', auth: client.oauth2 }).users.messages.send({
      userId: 'me',
      requestBody: { raw },
    });
    appendGmailLog(userId, { to: opts.to, subject: opts.subject, trigger: opts.trigger, ok: true, sentAt: new Date().toISOString() });
    return { ok: true, from: client.connection.email };
  } catch (error: any) {
    const reason = error?.response?.data?.error?.message || error?.message || 'Gmail send failed';
    const code = error?.code ?? error?.response?.status;
    if (code === 401 || /invalid_grant/i.test(reason)) updateGmailConnection(userId, { status: 'needs_reauth' });
    appendGmailLog(userId, { to: opts.to, subject: opts.subject, trigger: opts.trigger, ok: false, error: reason, sentAt: new Date().toISOString() });
    return { ok: false, error: reason };
  }
}
