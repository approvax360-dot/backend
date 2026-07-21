import { createHash } from 'crypto';
import prisma from '../../database';
import { meetingScopeWhere } from '../../utils/meetingListQuery';
import {
  eventWindowToMeetingFields,
  resolveEventWindow,
  toGoogleDateTime,
} from '../../utils/eventTime';
import { getFrontendUrl, parseConnectionSettings, isCalendarSyncConfigured } from './config';
import { withCalendarClient } from './googleClient';
import type { CalendarConnection } from '@prisma/client';

const DEBOUNCE_MS = 3000;
const pendingMeetingSync = new Map<string, NodeJS.Timeout>();
const pendingPlannerSync = new Map<string, NodeJS.Timeout>();

const hashContent = (obj: Record<string, unknown>): string =>
  createHash('sha256').update(JSON.stringify(obj)).digest('hex');

const addDays = (d: Date, days: number): Date =>
  new Date(d.getTime() + days * 24 * 3600 * 1000);

// ---------------------------------------------------------------------------
// Meeting payload
// ---------------------------------------------------------------------------

interface MeetingDoc {
  id: string;
  title: string;
  status: string;
  meetingDate: Date | null;
  meetingTime: string | null;
  meetingDuration: string | null;
  meetingLocation: string | null;
  meetingTimezone: string | null;
  createdById: string;
  chairUserId: string | null;
}

export const buildMeetingEventPayload = (doc: MeetingDoc) => {
  const window = resolveEventWindow(
    doc.meetingDate,
    doc.meetingTime,
    doc.meetingDuration,
    doc.meetingTimezone,
  );
  if (!window) return null;

  const frontend = getFrontendUrl();
  const description = `Open in ApprovaX: ${frontend}/meetings/${doc.id}`;

  const body: Record<string, unknown> = {
    summary: doc.title,
    location: doc.meetingLocation || undefined,
    description,
    start: { dateTime: toGoogleDateTime(window.startAt, window.timezone), timeZone: window.timezone },
    end: { dateTime: toGoogleDateTime(window.endAt, window.timezone), timeZone: window.timezone },
    extendedProperties: {
      private: {
        approvaxSource: 'meeting',
        approvaxId: doc.id,
      },
    },
    status: doc.status === 'rejected' ? 'cancelled' : 'confirmed',
  };

  return { body, hash: hashContent(body), window };
};

// ---------------------------------------------------------------------------
// Audience
// ---------------------------------------------------------------------------

export const getMeetingAudienceUserIds = async (documentId: string): Promise<string[]> => {
  const doc = await prisma.document.findUnique({
    where: { id: documentId },
    select: {
      createdById: true,
      chairUserId: true,
      participants: { select: { userId: true } },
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
// Outbound: meetings
// ---------------------------------------------------------------------------

export const syncMeetingToConnections = async (
  documentId: string,
  opts?: { userIds?: string[]; skipDebounce?: boolean },
): Promise<void> => {
  const doc = await prisma.document.findUnique({
    where: { id: documentId },
    select: {
      id: true,
      title: true,
      status: true,
      meetingDate: true,
      meetingTime: true,
      meetingDuration: true,
      meetingLocation: true,
      meetingTimezone: true,
      createdById: true,
      chairUserId: true,
    },
  });
  if (!doc || !doc.meetingDate) return;

  const payload = buildMeetingEventPayload(doc);
  if (!payload) return;

  const audience = opts?.userIds ?? (await getMeetingAudienceUserIds(documentId));
  const audienceSet = new Set(audience);

  const connections = await prisma.calendarConnection.findMany({
    where: {
      userId: { in: audience },
      provider: 'google',
      status: 'active',
      appCalendarId: { not: null },
    },
  });

  const activeConnIds = new Set<string>();

  for (const conn of connections) {
    const settings = parseConnectionSettings(conn.settings);
    if (!settings.syncMeetings || !conn.appCalendarId) continue;
    activeConnIds.add(conn.id);

    const existingLink = await prisma.calendarEventLink.findUnique({
      where: {
        connectionId_sourceType_sourceId: {
          connectionId: conn.id,
          sourceType: 'meeting',
          sourceId: documentId,
        },
      },
    });

    if (existingLink?.contentHash === payload.hash && existingLink.status === 'synced') {
      continue;
    }

    try {
      await withCalendarClient(conn, async (cal) => {
        if (existingLink?.googleEventId) {
          await cal.events.patch({
            calendarId: conn.appCalendarId!,
            eventId: existingLink.googleEventId,
            requestBody: payload.body as any,
          });
          await prisma.calendarEventLink.update({
            where: { id: existingLink.id },
            data: {
              contentHash: payload.hash,
              lastPushedAt: new Date(),
              status: 'synced',
            },
          });
        } else {
          const inserted = await cal.events.insert({
            calendarId: conn.appCalendarId!,
            requestBody: payload.body as any,
          });
          if (!inserted.data.id) return;
          await prisma.calendarEventLink.upsert({
            where: {
              connectionId_sourceType_sourceId: {
                connectionId: conn.id,
                sourceType: 'meeting',
                sourceId: documentId,
              },
            },
            create: {
              connectionId: conn.id,
              userId: conn.userId,
              sourceType: 'meeting',
              sourceId: documentId,
              googleEventId: inserted.data.id,
              contentHash: payload.hash,
              lastPushedAt: new Date(),
              status: 'synced',
            },
            update: {
              googleEventId: inserted.data.id,
              contentHash: payload.hash,
              lastPushedAt: new Date(),
              status: 'synced',
            },
          });
        }
      });
    } catch (err) {
      console.error(`[calendarSync] Push meeting ${documentId} for user ${conn.userId}:`, err);
    }
  }

  // Remove mirrors for users no longer in audience
  const staleLinks = await prisma.calendarEventLink.findMany({
    where: { sourceType: 'meeting', sourceId: documentId },
    include: { connection: true },
  });
  for (const link of staleLinks) {
    if (activeConnIds.has(link.connectionId)) continue;
    if (!audienceSet.has(link.userId)) {
      await deleteGoogleEventLink(link);
    }
  }
};

const deleteGoogleEventLink = async (link: {
  id: string;
  googleEventId: string;
  connection: CalendarConnection;
}): Promise<void> => {
  const conn = link.connection;
  if (conn.appCalendarId && conn.status === 'active') {
    try {
      await withCalendarClient(conn, async (cal) => {
        await cal.events.delete({
          calendarId: conn.appCalendarId!,
          eventId: link.googleEventId,
        });
      });
    } catch {
      // event may already be gone
    }
  }
  await prisma.calendarEventLink.delete({ where: { id: link.id } });
};

export const scheduleMeetingSync = (documentId: string): void => {
  if (!isCalendarSyncConfigured()) return;
  const existing = pendingMeetingSync.get(documentId);
  if (existing) clearTimeout(existing);
  pendingMeetingSync.set(
    documentId,
    setTimeout(() => {
      pendingMeetingSync.delete(documentId);
      syncMeetingToConnections(documentId).catch((err) =>
        console.error('[calendarSync] scheduleMeetingSync:', err),
      );
    }, DEBOUNCE_MS),
  );
};

export const backfillMeetingsForUser = async (userId: string): Promise<void> => {
  // Sync all materialized meetings the user can see — not just the last week.
  const from = addDays(new Date(), -365);
  const to = addDays(new Date(), 365);
  const scope = meetingScopeWhere(userId);
  const docs = await prisma.document.findMany({
    where: {
      AND: [scope, { meetingDate: { gte: from, lte: to } }],
    },
    select: { id: true },
  });
  for (const d of docs) {
    await syncMeetingToConnections(d.id, { userIds: [userId] });
  }
  await prisma.calendarConnection.updateMany({
    where: { userId, provider: 'google' },
    data: { lastSyncedAt: new Date() },
  });
};

// ---------------------------------------------------------------------------
// Outbound: personal planner
// ---------------------------------------------------------------------------

interface PlannerTask {
  id: string;
  title: string;
  content: string | null;
  startAt: Date | null;
  endAt: Date | null;
  dueDate: Date | null;
  category: string;
  userId: string;
  completed: boolean;
}

export const buildPlannerEventPayload = (task: PlannerTask) => {
  let startAt = task.startAt;
  let endAt = task.endAt;
  if (!startAt && task.dueDate && task.category === 'meeting') {
    const w = resolveEventWindow(task.dueDate, '09:00', '1 hour', null);
    if (w) {
      startAt = w.startAt;
      endAt = w.endAt;
    }
  }
  if (!startAt || !endAt) return null;

  const tz = process.env.DEFAULT_TIMEZONE || 'Asia/Kolkata';
  const body: Record<string, unknown> = {
    summary: task.title,
    description: task.content || undefined,
    start: { dateTime: toGoogleDateTime(startAt, tz), timeZone: tz },
    end: { dateTime: toGoogleDateTime(endAt, tz), timeZone: tz },
    extendedProperties: {
      private: {
        approvaxSource: 'personal_task',
        approvaxId: task.id,
      },
    },
    status: task.completed ? 'cancelled' : 'confirmed',
  };
  return { body, hash: hashContent(body) };
};

export const syncPersonalTaskToConnection = async (taskId: string): Promise<void> => {
  const task = await prisma.personalTask.findUnique({ where: { id: taskId } });
  if (!task) return;

  const conn = await prisma.calendarConnection.findUnique({
    where: { userId_provider: { userId: task.userId, provider: 'google' } },
  });
  if (!conn || conn.status !== 'active' || !conn.appCalendarId) return;

  const settings = parseConnectionSettings(conn.settings);
  if (!settings.syncPlanner) return;

  const payload = buildPlannerEventPayload(task);
  const existingLink = await prisma.calendarEventLink.findUnique({
    where: {
      connectionId_sourceType_sourceId: {
        connectionId: conn.id,
        sourceType: 'personal_task',
        sourceId: taskId,
      },
    },
  });

  if (!payload) {
    if (existingLink) await deleteGoogleEventLink({ ...existingLink, connection: conn });
    return;
  }

  if (existingLink?.contentHash === payload.hash && existingLink.status === 'synced') return;

  try {
    await withCalendarClient(conn, async (cal) => {
      if (existingLink?.googleEventId) {
        await cal.events.patch({
          calendarId: conn.appCalendarId!,
          eventId: existingLink.googleEventId,
          requestBody: payload.body as any,
        });
        await prisma.calendarEventLink.update({
          where: { id: existingLink.id },
          data: { contentHash: payload.hash, lastPushedAt: new Date(), status: 'synced' },
        });
      } else {
        const inserted = await cal.events.insert({
          calendarId: conn.appCalendarId!,
          requestBody: payload.body as any,
        });
        if (!inserted.data.id) return;
        await prisma.calendarEventLink.upsert({
          where: {
            connectionId_sourceType_sourceId: {
              connectionId: conn.id,
              sourceType: 'personal_task',
              sourceId: taskId,
            },
          },
          create: {
            connectionId: conn.id,
            userId: conn.userId,
            sourceType: 'personal_task',
            sourceId: taskId,
            googleEventId: inserted.data.id,
            contentHash: payload.hash,
            lastPushedAt: new Date(),
            status: 'synced',
          },
          update: {
            googleEventId: inserted.data.id,
            contentHash: payload.hash,
            lastPushedAt: new Date(),
            status: 'synced',
          },
        });
      }
    });
  } catch (err) {
    console.error(`[calendarSync] Push planner task ${taskId}:`, err);
  }
};

export const schedulePlannerSync = (taskId: string): void => {
  if (!isCalendarSyncConfigured()) return;
  const existing = pendingPlannerSync.get(taskId);
  if (existing) clearTimeout(existing);
  pendingPlannerSync.set(
    taskId,
    setTimeout(() => {
      pendingPlannerSync.delete(taskId);
      syncPersonalTaskToConnection(taskId).catch((err) =>
        console.error('[calendarSync] schedulePlannerSync:', err),
      );
    }, DEBOUNCE_MS),
  );
};

export const deletePlannerSync = async (taskId: string): Promise<void> => {
  const link = await prisma.calendarEventLink.findFirst({
    where: { sourceType: 'personal_task', sourceId: taskId },
    include: { connection: true },
  });
  if (link) await deleteGoogleEventLink(link);
};

/** Re-push authoritative meeting state (Tier 2 revert). */
export const revertMeetingMirror = async (
  connectionId: string,
  documentId: string,
): Promise<void> => {
  const conn = await prisma.calendarConnection.findUnique({ where: { id: connectionId } });
  if (!conn) return;
  await syncMeetingToConnections(documentId, { userIds: [conn.userId] });
};
