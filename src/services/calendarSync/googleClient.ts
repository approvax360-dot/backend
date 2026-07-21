import { google, calendar_v3 } from 'googleapis';
import prisma from '../../database';
import { decryptToken, encryptToken } from '../../utils/tokenCrypto';
import { GOOGLE_CALENDAR_SCOPE } from './config';
import type { CalendarConnection } from '@prisma/client';

export type GoogleCalendarClient = calendar_v3.Calendar;

const buildOAuth2 = () => {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const redirectUri = process.env.GOOGLE_OAUTH_REDIRECT_URI;
  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error('Google OAuth is not configured');
  }
  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
};

export const getGoogleOAuth2Client = () => buildOAuth2();

export const getGoogleAuthUrl = (state: string): string => {
  const oauth2 = buildOAuth2();
  return oauth2.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: [GOOGLE_CALENDAR_SCOPE],
    state,
  });
};

const persistRefreshedTokens = async (
  connectionId: string,
  accessToken: string,
  expiryDate: number | null | undefined,
): Promise<void> => {
  await prisma.calendarConnection.update({
    where: { id: connectionId },
    data: {
      accessTokenEnc: encryptToken(accessToken),
      tokenExpiresAt: expiryDate ? new Date(expiryDate) : null,
      updatedAt: new Date(),
    },
  });
};

export const markConnectionNeedsReauth = async (connectionId: string): Promise<void> => {
  await prisma.calendarConnection.update({
    where: { id: connectionId },
    data: { status: 'needs_reauth', updatedAt: new Date() },
  });
};

/** Build an authenticated Google Calendar client for a stored connection. */
export const getCalendarClientForConnection = async (
  connection: CalendarConnection,
): Promise<GoogleCalendarClient> => {
  const oauth2 = buildOAuth2();
  oauth2.setCredentials({
    access_token: decryptToken(connection.accessTokenEnc),
    refresh_token: connection.refreshTokenEnc
      ? decryptToken(connection.refreshTokenEnc)
      : undefined,
    expiry_date: connection.tokenExpiresAt?.getTime(),
  });

  oauth2.on('tokens', async (tokens) => {
    if (!tokens.access_token) return;
    try {
      await persistRefreshedTokens(connection.id, tokens.access_token, tokens.expiry_date);
    } catch (err) {
      console.error('[calendarSync] Failed to persist refreshed tokens:', err);
    }
  });

  return google.calendar({ version: 'v3', auth: oauth2 });
};

export const withCalendarClient = async <T>(
  connection: CalendarConnection,
  fn: (cal: GoogleCalendarClient) => Promise<T>,
): Promise<T> => {
  try {
    const cal = await getCalendarClientForConnection(connection);
    return await fn(cal);
  } catch (err: any) {
    const code = err?.code ?? err?.response?.status;
    const reason = err?.response?.data?.error?.message || err?.message;
    if (code === 401 || /invalid_grant/i.test(reason || '')) {
      await markConnectionNeedsReauth(connection.id);
    }
    throw err;
  }
};
