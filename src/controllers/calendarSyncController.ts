import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import {
  buildConnectUrl,
  disconnectCalendar,
  ensureAppCalendar,
  getConnectionStatus,
  handleOAuthCallback,
  redirectAfterOAuth,
} from '../services/calendarSync/connectionService';
import { isCalendarSyncConfigured } from '../services/calendarSync/config';
import { incrementalSync } from '../services/calendarSync/inboundSync';
import { backfillMeetingsForUser } from '../services/calendarSync/syncEngine';
import prisma from '../database';

export const getConnectUrl = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isCalendarSyncConfigured()) {
      res.status(503).json({ error: 'Calendar sync is not configured on this server' });
      return;
    }
    const url = buildConnectUrl(req.user!.userId);
    if (!url) {
      res.status(503).json({ error: 'Calendar sync is not available' });
      return;
    }
    res.json({ url });
  } catch (err: any) {
    console.error('[calendarSync] getConnectUrl:', err);
    res.status(500).json({ error: 'Failed to build connect URL' });
  }
};

export const oauthCallback = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const code = typeof req.query.code === 'string' ? req.query.code : undefined;
    const state = typeof req.query.state === 'string' ? req.query.state : undefined;
    if (!code || !state) {
      res.redirect(redirectAfterOAuth(false, 'missing_params'));
      return;
    }
    const result = await handleOAuthCallback(code, state);
    res.redirect(redirectAfterOAuth(result.ok, result.error));
  } catch (err: any) {
    console.error('[calendarSync] oauthCallback:', err);
    res.redirect(redirectAfterOAuth(false, 'callback_error'));
  }
};

export const getStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const status = await getConnectionStatus(req.user!.userId);
    res.json(status);
  } catch (err: any) {
    console.error('[calendarSync] getStatus:', err);
    res.status(500).json({ error: 'Failed to load calendar sync status' });
  }
};

export const disconnect = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    await disconnectCalendar(req.user!.userId);
    res.json({ ok: true });
  } catch (err: any) {
    console.error('[calendarSync] disconnect:', err);
    res.status(500).json({ error: 'Failed to disconnect calendar' });
  }
};

export const backfillNow = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isCalendarSyncConfigured()) {
      res.status(503).json({ error: 'Calendar sync is not configured' });
      return;
    }
    const userId = req.user!.userId;
    const calendarId = await ensureAppCalendar(userId);
    if (!calendarId) {
      res.status(400).json({ error: 'Google Calendar is not connected or setup is incomplete' });
      return;
    }
    await backfillMeetingsForUser(userId);
    const synced = await prisma.calendarEventLink.count({
      where: { userId, sourceType: 'meeting', status: 'synced' },
    });
    res.json({ ok: true, syncedMeetings: synced });
  } catch (err: any) {
    console.error('[calendarSync] backfillNow:', err);
    res.status(500).json({ error: 'Failed to sync meetings to Google' });
  }
};

/** Google Calendar push notification endpoint (no JWT — validated by channel token). */
export const webhook = async (req: AuthRequest, res: Response): Promise<void> => {
  res.status(200).send();

  const channelId = req.headers['x-goog-channel-id'] as string | undefined;
  const token = req.headers['x-goog-channel-token'] as string | undefined;
  const resourceState = req.headers['x-goog-resource-state'] as string | undefined;

  if (!channelId || !token) return;
  if (resourceState === 'sync') return; // channel verification ping

  try {
    const conn = await prisma.calendarConnection.findFirst({
      where: { channelId, channelToken: token, status: 'active' },
    });
    if (!conn) return;

    incrementalSync(conn.id).catch((err) =>
      console.error('[calendarSync] webhook incrementalSync:', err),
    );
  } catch (err) {
    console.error('[calendarSync] webhook:', err);
  }
};
