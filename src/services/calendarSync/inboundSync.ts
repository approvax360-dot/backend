import { randomUUID } from 'crypto';
import prisma from '../../database';
import { createNotification, NotificationTypes } from '../notificationService';
import { eventWindowToMeetingFields } from '../../utils/eventTime';
import { getPublicApiUrl } from './config';
import { withCalendarClient } from './googleClient';
import {
  revertMeetingMirror,
  scheduleMeetingSync,
  syncMeetingToConnections,
} from './syncEngine';
import type { CalendarConnection } from '@prisma/client';
import type { calendar_v3 } from 'googleapis';

const WATCH_TTL_MS = 6 * 24 * 3600 * 1000; // 6 days (renew before 7-day max)

// ---------------------------------------------------------------------------
// Push channel (webhook)
// ---------------------------------------------------------------------------

export const registerPushChannel = async (connection: CalendarConnection): Promise<void> => {
  if (!connection.appCalendarId) return;

  const channelId = randomUUID();
  const channelToken = connection.channelToken || randomUUID();
  const expiration = Date.now() + WATCH_TTL_MS;

  await withCalendarClient(connection, async (cal) => {
    if (connection.channelId && connection.channelResourceId) {
      try {
        await cal.channels.stop({
          requestBody: {
            id: connection.channelId,
            resourceId: connection.channelResourceId,
          },
        });
      } catch {
        // ignore
      }
    }

    const watch = await cal.events.watch({
      calendarId: connection.appCalendarId!,
      requestBody: {
        id: channelId,
        type: 'web_hook',
        address: `${getPublicApiUrl()}/api/calendar-sync/webhook`,
        token: channelToken,
        expiration: String(expiration),
      },
    });

    await prisma.calendarConnection.update({
      where: { id: connection.id },
      data: {
        channelId,
        channelResourceId: watch.data.resourceId || null,
        channelToken,
        channelExpiresAt: new Date(expiration),
      },
    });
  });
};

// ---------------------------------------------------------------------------
// Incremental pull
// ---------------------------------------------------------------------------

const parseGoogleInstant = (
  event: calendar_v3.Schema$Event,
): { startAt: Date; endAt: Date; timezone: string } | null => {
  const start = event.start?.dateTime || event.start?.date;
  const end = event.end?.dateTime || event.end?.date;
  if (!start || !end) return null;
  const tz = event.start?.timeZone || process.env.DEFAULT_TIMEZONE || 'Asia/Kolkata';
  const startAt = new Date(start);
  const endAt = new Date(end);
  if (isNaN(startAt.getTime()) || isNaN(endAt.getTime())) return null;
  return { startAt, endAt, timezone: tz };
};

const isOrganizerForMeeting = (
  userId: string,
  doc: { createdById: string; chairUserId: string | null },
): boolean => userId === doc.createdById || userId === doc.chairUserId;

export const incrementalSync = async (connectionId: string): Promise<void> => {
  const connection = await prisma.calendarConnection.findUnique({
    where: { id: connectionId },
  });
  if (!connection || connection.status !== 'active' || !connection.appCalendarId) return;

  await withCalendarClient(connection, async (cal) => {
    let pageToken: string | undefined;
    let syncToken = connection.syncToken || undefined;
    const changedEvents: calendar_v3.Schema$Event[] = [];

    try {
      do {
        const res = await cal.events.list({
          calendarId: connection.appCalendarId!,
          syncToken,
          pageToken,
          showDeleted: true,
          singleEvents: true,
        });
        if (res.data.items) changedEvents.push(...res.data.items);
        pageToken = res.data.nextPageToken || undefined;
        if (res.data.nextSyncToken) {
          syncToken = res.data.nextSyncToken;
        }
      } while (pageToken);
    } catch (err: any) {
      if (err?.code === 410 || err?.response?.status === 410) {
        // Full resync
        await prisma.calendarConnection.update({
          where: { id: connection.id },
          data: { syncToken: null },
        });
        return incrementalSync(connectionId);
      }
      throw err;
    }

    if (syncToken && syncToken !== connection.syncToken) {
      await prisma.calendarConnection.update({
        where: { id: connection.id },
        data: { syncToken, lastSyncedAt: new Date() },
      });
    }

    for (const event of changedEvents) {
      await processInboundEvent(connection, event);
    }
  });
};

const processInboundEvent = async (
  connection: CalendarConnection,
  event: calendar_v3.Schema$Event,
): Promise<void> => {
  if (!event.id) return;

  const link = await prisma.calendarEventLink.findFirst({
    where: { connectionId: connection.id, googleEventId: event.id },
  });

  const isDeleted = event.status === 'cancelled';

  if (!link) {
    // Ignore unknown events — we only sync ApprovaX-originated links
    return;
  }

  if (isDeleted) {
    if (link.sourceType === 'meeting') {
      await prisma.calendarEventLink.update({
        where: { id: link.id },
        data: { status: 'orphaned', lastPulledAt: new Date() },
      });
      await createNotification({
        userId: connection.userId,
        type: NotificationTypes.CALENDAR_SYNC,
        title: 'Calendar mirror removed',
        message:
          'A meeting mirror was removed from your Google calendar. ApprovaX will restore it on the next sync.',
        link: `/meetings/${link.sourceId}`,
        metadata: { documentId: link.sourceId, source: 'google_delete' },
      });
      scheduleMeetingSync(link.sourceId);
    } else if (link.sourceType === 'interview') {
      await prisma.interviewSchedule.update({
        where: { id: link.sourceId },
        data: { status: 'cancelled' },
      }).catch(() => undefined);
      await prisma.calendarEventLink.update({
        where: { id: link.id },
        data: { status: 'orphaned', lastPulledAt: new Date() },
      });
    } else if (link.sourceType === 'personal_task') {
      await prisma.personalTask.update({
        where: { id: link.sourceId },
        data: { startAt: null, endAt: null },
      });
      await prisma.calendarEventLink.update({
        where: { id: link.id },
        data: { status: 'orphaned', lastPulledAt: new Date() },
      });
      await createNotification({
        userId: connection.userId,
        type: NotificationTypes.CALENDAR_SYNC,
        title: 'Planner event unscheduled',
        message: 'A planner event was removed from Google Calendar and unscheduled in ApprovaX.',
        link: '/my-tasks',
        metadata: { taskId: link.sourceId },
      });
    }
    return;
  }

  const window = parseGoogleInstant(event);
  if (!window) return;

  if (link.sourceType === 'interview') {
    const durationMinutes = Math.max(15, Math.round((window.endAt.getTime() - window.startAt.getTime()) / 60000));
    await prisma.interviewSchedule.update({
      where: { id: link.sourceId },
      data: {
        scheduledAt: window.startAt,
        durationMinutes,
        status: 'rescheduled',
      },
    }).catch(() => undefined);
    await prisma.calendarEventLink.update({
      where: { id: link.id },
      data: { lastPulledAt: new Date(), status: 'synced' },
    });
    return;
  }

  if (link.sourceType === 'personal_task') {
    await prisma.personalTask.update({
      where: { id: link.sourceId },
      data: { startAt: window.startAt, endAt: window.endAt },
    });
    await prisma.calendarEventLink.update({
      where: { id: link.id },
      data: { lastPulledAt: new Date(), status: 'synced' },
    });
    return;
  }

  if (link.sourceType === 'meeting') {
    const doc = await prisma.document.findUnique({
      where: { id: link.sourceId },
      select: {
        id: true,
        title: true,
        createdById: true,
        chairUserId: true,
        meetingDate: true,
        meetingTime: true,
      },
    });
    if (!doc) return;

    if (isOrganizerForMeeting(connection.userId, doc)) {
      const fields = eventWindowToMeetingFields(
        window.startAt,
        window.endAt,
        window.timezone,
      );
      const updateData: Record<string, unknown> = {
        meetingDate: fields.meetingDate,
        meetingTime: fields.meetingTime,
        meetingDuration: fields.meetingDuration,
        meetingTimezone: fields.meetingTimezone,
      };
      if (event.location) updateData.meetingLocation = event.location;
      await prisma.document.update({
        where: { id: doc.id },
        data: updateData as any,
      });
      await prisma.calendarEventLink.update({
        where: { id: link.id },
        data: { lastPulledAt: new Date(), status: 'synced' },
      });

      const notifyIds = await getMeetingStakeholderIds(doc.id);
      for (const uid of notifyIds) {
        if (uid === connection.userId) continue;
        await createNotification({
          userId: uid,
          type: NotificationTypes.MEETING_INVITATION,
          title: 'Meeting rescheduled',
          message: `"${doc.title}" was rescheduled via Google Calendar.`,
          link: `/meetings/${doc.id}`,
          metadata: { documentId: doc.id, source: 'google_reschedule' },
        });
      }

      scheduleMeetingSync(doc.id);
    } else {
      await revertMeetingMirror(connection.id, doc.id);
      await createNotification({
        userId: connection.userId,
        type: NotificationTypes.CALENDAR_SYNC,
        title: 'Calendar change reverted',
        message: `Your mirror of "${doc.title}" was updated to match the official meeting schedule.`,
        link: `/meetings/${doc.id}`,
        metadata: { documentId: doc.id },
      });
    }
  }
};

const getMeetingStakeholderIds = async (documentId: string): Promise<string[]> => {
  const doc = await prisma.document.findUnique({
    where: { id: documentId },
    select: {
      createdById: true,
      chairUserId: true,
      participants: { where: { userId: { not: null } }, select: { userId: true } },
    },
  });
  if (!doc) return [];
  const ids = new Set<string>([doc.createdById]);
  if (doc.chairUserId) ids.add(doc.chairUserId);
  for (const p of doc.participants) {
    if (p.userId) ids.add(p.userId);
  }
  return [...ids];
};

// ---------------------------------------------------------------------------
// Reconcile orphaned links (nightly)
// ---------------------------------------------------------------------------

export const reconcileOrphanedLinks = async (): Promise<void> => {
  const orphans = await prisma.calendarEventLink.findMany({
    where: { status: 'orphaned', sourceType: 'meeting' },
    select: { sourceId: true },
    distinct: ['sourceId'],
  });
  for (const o of orphans) {
    scheduleMeetingSync(o.sourceId);
  }
};

export const renewExpiringChannels = async (): Promise<void> => {
  const threshold = new Date(Date.now() + 24 * 3600 * 1000);
  const connections = await prisma.calendarConnection.findMany({
    where: {
      status: 'active',
      appCalendarId: { not: null },
      OR: [{ channelExpiresAt: null }, { channelExpiresAt: { lt: threshold } }],
    },
  });
  for (const conn of connections) {
    try {
      await registerPushChannel(conn);
    } catch (err) {
      console.error('[calendarSync] Channel renewal failed:', conn.id, err);
    }
  }
};

export const pollActiveConnections = async (): Promise<void> => {
  const connections = await prisma.calendarConnection.findMany({
    where: { status: 'active', appCalendarId: { not: null } },
    select: { id: true },
  });
  for (const c of connections) {
    try {
      await incrementalSync(c.id);
    } catch (err) {
      console.error('[calendarSync] Poll sync failed:', c.id, err);
    }
  }
};
