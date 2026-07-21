import { randomBytes, randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import prisma from '../../database';
import { encryptToken } from '../../utils/tokenCrypto';
import {
  APPROVAX_CALENDAR_SUMMARY,
  defaultConnectionSettings,
  getFrontendUrl,
  getPublicApiUrl,
  isCalendarSyncConfigured,
} from './config';
import {
  getGoogleAuthUrl,
  getGoogleOAuth2Client,
  withCalendarClient,
} from './googleClient';
import { backfillMeetingsForUser } from './syncEngine';
import { registerPushChannel } from './inboundSync';

const OAUTH_STATE_PURPOSE = 'calendar_oauth';
const STATE_TTL_SEC = 600;

const getJwtSecret = (): string => {
  const fromEnv = process.env.JWT_SECRET;
  if (fromEnv && fromEnv.length >= 32) return fromEnv;
  throw new Error('JWT_SECRET required for calendar OAuth state');
};

export const signOAuthState = (userId: string): string =>
  jwt.sign({ userId, purpose: OAUTH_STATE_PURPOSE }, getJwtSecret(), {
    expiresIn: STATE_TTL_SEC,
    issuer: process.env.JWT_ISSUER || 'approvax360',
  });

export const verifyOAuthState = (state: string): string | null => {
  try {
    const decoded = jwt.verify(state, getJwtSecret(), {
      issuer: process.env.JWT_ISSUER || 'approvax360',
    }) as jwt.JwtPayload & { userId?: string; purpose?: string };
    if (decoded?.purpose !== OAUTH_STATE_PURPOSE || typeof decoded.userId !== 'string') {
      return null;
    }
    return decoded.userId;
  } catch {
    return null;
  }
};

export const buildConnectUrl = (userId: string): string | null => {
  if (!isCalendarSyncConfigured()) return null;
  const state = signOAuthState(userId);
  return getGoogleAuthUrl(state);
};

const findOrCreateApprovaXCalendar = async (
  connectionId: string,
  accessToken: string,
  refreshToken: string | undefined,
  expiryDate: number | null | undefined,
): Promise<{ calendarId: string; accountEmail: string | null }> => {
  const oauth2 = getGoogleOAuth2Client();
  oauth2.setCredentials({
    access_token: accessToken,
    refresh_token: refreshToken,
    expiry_date: expiryDate ?? undefined,
  });
  const { google } = await import('googleapis');
  const cal = google.calendar({ version: 'v3', auth: oauth2 });

  // calendar.app.created cannot list all calendars — list may 403. Try list,
  // then always fall through to insert if not found (insert is allowed).
  let existingId: string | null = null;
  try {
    const list = await cal.calendarList.list({ maxResults: 250 });
    existingId =
      (list.data.items || []).find((c) => c.summary === APPROVAX_CALENDAR_SUMMARY)?.id || null;
  } catch (listErr: any) {
    console.warn(
      '[calendarSync] calendarList.list skipped:',
      listErr?.response?.data?.error?.message || listErr?.message,
    );
  }
  if (existingId) {
    return { calendarId: existingId, accountEmail: null };
  }

  const created = await cal.calendars.insert({
    requestBody: {
      summary: APPROVAX_CALENDAR_SUMMARY,
      description: 'Meetings and planner events synced from ApprovaX',
      timeZone: process.env.DEFAULT_TIMEZONE || 'Asia/Kolkata',
    },
  });
  if (!created.data.id) throw new Error('Google did not return a calendar id');

  return { calendarId: created.data.id, accountEmail: null };
};

export const handleOAuthCallback = async (
  code: string,
  state: string,
): Promise<{ ok: boolean; error?: string }> => {
  const userId = verifyOAuthState(state);
  if (!userId) return { ok: false, error: 'invalid_state' };

  try {
    const oauth2 = getGoogleOAuth2Client();
    const { tokens } = await oauth2.getToken(code);
    if (!tokens.access_token) return { ok: false, error: 'no_access_token' };

    oauth2.setCredentials(tokens);
    const { google } = await import('googleapis');
    const oauth2Api = google.oauth2({ version: 'v2', auth: oauth2 });
    let accountEmail: string | null = null;
    try {
      const me = await oauth2Api.userinfo.get();
      accountEmail = me.data.email || null;
    } catch {
      // non-fatal
    }

    const settingsJson = JSON.stringify(defaultConnectionSettings());
    const channelToken = randomBytes(24).toString('hex');

    let connection = await prisma.calendarConnection.findUnique({
      where: { userId_provider: { userId, provider: 'google' } },
    });

    if (connection) {
      connection = await prisma.calendarConnection.update({
        where: { id: connection.id },
        data: {
          accessTokenEnc: encryptToken(tokens.access_token),
          refreshTokenEnc: tokens.refresh_token
            ? encryptToken(tokens.refresh_token)
            : connection.refreshTokenEnc,
          tokenExpiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
          accountEmail: accountEmail || connection.accountEmail,
          status: 'active',
          channelToken,
          settings: settingsJson,
          updatedAt: new Date(),
        },
      });
    } else {
      connection = await prisma.calendarConnection.create({
        data: {
          userId,
          provider: 'google',
          accountEmail,
          accessTokenEnc: encryptToken(tokens.access_token),
          refreshTokenEnc: tokens.refresh_token ? encryptToken(tokens.refresh_token) : null,
          tokenExpiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
          status: 'active',
          channelToken,
          settings: settingsJson,
        },
      });
    }

    let calendarId = connection.appCalendarId;
    if (!calendarId) {
      const { calendarId: newId } = await findOrCreateApprovaXCalendar(
        connection.id,
        tokens.access_token,
        tokens.refresh_token || undefined,
        tokens.expiry_date,
      );
      calendarId = newId;
      connection = await prisma.calendarConnection.update({
        where: { id: connection.id },
        data: { appCalendarId: calendarId },
      });
    }

    try {
      await registerPushChannel(connection);
    } catch (watchErr) {
      console.warn('[calendarSync] Push channel registration failed (polling will cover):', watchErr);
    }

    backfillMeetingsForUser(userId).catch((err) =>
      console.error('[calendarSync] Backfill failed:', err),
    );

    return { ok: true };
  } catch (err: any) {
    console.error('[calendarSync] OAuth callback error:', err);
    return { ok: false, error: err?.message || 'oauth_failed' };
  }
};

export const ensureAppCalendar = async (userId: string): Promise<string | null> => {
  const conn = await prisma.calendarConnection.findUnique({
    where: { userId_provider: { userId, provider: 'google' } },
  });
  if (!conn || conn.status !== 'active') return null;
  if (conn.appCalendarId) return conn.appCalendarId;

  try {
    const { decryptToken } = await import('../../utils/tokenCrypto');
    const { calendarId } = await findOrCreateApprovaXCalendar(
      conn.id,
      decryptToken(conn.accessTokenEnc),
      conn.refreshTokenEnc ? decryptToken(conn.refreshTokenEnc) : undefined,
      conn.tokenExpiresAt?.getTime(),
    );
    await prisma.calendarConnection.update({
      where: { id: conn.id },
      data: { appCalendarId: calendarId },
    });
    backfillMeetingsForUser(userId).catch((err) =>
      console.error('[calendarSync] Backfill after ensureAppCalendar:', err),
    );
    return calendarId;
  } catch (err) {
    console.error('[calendarSync] ensureAppCalendar failed:', err);
    return null;
  }
};

export const getConnectionStatus = async (userId: string) => {
  if (!isCalendarSyncConfigured()) {
    return { configured: false, connected: false };
  }
  let conn = await prisma.calendarConnection.findUnique({
    where: { userId_provider: { userId, provider: 'google' } },
    select: {
      id: true,
      provider: true,
      accountEmail: true,
      status: true,
      lastSyncedAt: true,
      appCalendarId: true,
      settings: true,
      channelExpiresAt: true,
      updatedAt: true,
    },
  });
  if (!conn) {
    return { configured: true, connected: false };
  }

  // Self-heal: tokens saved but ApprovaX calendar never created (list API 403 bug).
  if (!conn.appCalendarId && conn.status === 'active') {
    await ensureAppCalendar(userId);
    conn = await prisma.calendarConnection.findUnique({
      where: { userId_provider: { userId, provider: 'google' } },
      select: {
        id: true,
        provider: true,
        accountEmail: true,
        status: true,
        lastSyncedAt: true,
        appCalendarId: true,
        settings: true,
        channelExpiresAt: true,
        updatedAt: true,
      },
    });
  }

  if (!conn) {
    return { configured: true, connected: false };
  }

  const { parseConnectionSettings } = await import('./config');
  return {
    configured: true,
    connected: true,
    calendarReady: Boolean(conn.appCalendarId),
    provider: conn.provider,
    accountEmail: conn.accountEmail,
    status: conn.status,
    lastSyncedAt: conn.lastSyncedAt,
    settings: parseConnectionSettings(conn.settings),
    channelActive: Boolean(
      conn.channelExpiresAt && conn.channelExpiresAt.getTime() > Date.now(),
    ),
  };
};

export const disconnectCalendar = async (userId: string): Promise<void> => {
  const conn = await prisma.calendarConnection.findUnique({
    where: { userId_provider: { userId, provider: 'google' } },
  });
  if (!conn) return;

  if (conn.channelId && conn.channelResourceId && conn.appCalendarId) {
    try {
      await withCalendarClient(conn, async (cal) => {
        await cal.channels.stop({
          requestBody: {
            id: conn.channelId!,
            resourceId: conn.channelResourceId!,
          },
        });
      });
    } catch {
      // channel may already be expired
    }
  }

  try {
    const oauth2 = getGoogleOAuth2Client();
    const { decryptToken } = await import('../../utils/tokenCrypto');
    oauth2.setCredentials({
      access_token: decryptToken(conn.accessTokenEnc),
      refresh_token: conn.refreshTokenEnc ? decryptToken(conn.refreshTokenEnc) : undefined,
    });
    await oauth2.revokeCredentials();
  } catch {
    // best-effort revoke
  }

  await prisma.calendarEventLink.deleteMany({ where: { connectionId: conn.id } });
  await prisma.calendarConnection.delete({ where: { id: conn.id } });
};

export const redirectAfterOAuth = (ok: boolean, error?: string): string => {
  const base = `${getFrontendUrl()}/meetings/calendar`;
  if (ok) return `${base}?sync=connected`;
  return `${base}?sync=error&reason=${encodeURIComponent(error || 'unknown')}`;
};
