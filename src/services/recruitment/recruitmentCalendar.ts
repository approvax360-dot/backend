import { createHash } from 'crypto';
import prisma from '../../database';
import { withCalendarClient } from '../calendarSync/googleClient';
import { appBaseUrl } from '../mail/mailTransport';

function hashContent(obj: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(obj)).digest('hex');
}

function toRfc3339(date: Date): string {
  return date.toISOString();
}

export async function syncInterviewCalendar(scheduleId: string): Promise<boolean> {
  const schedule = await prisma.interviewSchedule.findUnique({
    where: { id: scheduleId },
    include: {
      stage: true,
      application: {
        include: {
          candidate: true,
          requisition: true,
        },
      },
    },
  });
  if (!schedule) return false;

  const interviewerIds = (() => {
    try {
      const parsed = JSON.parse(schedule.interviewerIds || '[]');
      return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : [];
    } catch {
      return [];
    }
  })();

  const audience = [...new Set([...interviewerIds, schedule.application.requisition.assignedHrUserId])];
  const cancelled = schedule.status === 'cancelled';
  const start = schedule.scheduledAt;
  const end = new Date(start.getTime() + schedule.durationMinutes * 60 * 1000);
  const frontend = appBaseUrl();
  const location =
    schedule.mode === 'offline' ? schedule.location || undefined : schedule.meetingLink || schedule.location || undefined;
  const body: Record<string, unknown> = {
    summary: `Interview: ${schedule.application.candidate.name} · ${schedule.stage.name}`,
    location,
    description: [
      `Candidate: ${schedule.application.candidate.name}`,
      `Position: ${schedule.application.requisition.jobTitle}`,
      `Round: ${schedule.stage.name}`,
      schedule.meetingLink ? `Link: ${schedule.meetingLink}` : '',
      `Open in ApprovaX360: ${frontend}/recruitment/requisitions/${schedule.application.requisitionId}`,
    ]
      .filter(Boolean)
      .join('\n'),
    start: { dateTime: toRfc3339(start), timeZone: schedule.timezone },
    end: { dateTime: toRfc3339(end), timeZone: schedule.timezone },
    status: cancelled ? 'cancelled' : 'confirmed',
    extendedProperties: {
      private: { approvaxSource: 'interview', approvaxId: schedule.id },
    },
  };
  const contentHash = hashContent(body);

  const connections = await prisma.calendarConnection.findMany({
    where: {
      userId: { in: audience },
      provider: 'google',
      status: 'active',
      appCalendarId: { not: null },
    },
  });

  let synced = 0;
  for (const conn of connections) {
    if (!conn.appCalendarId) continue;
    const existing = await prisma.calendarEventLink.findUnique({
      where: {
        connectionId_sourceType_sourceId: {
          connectionId: conn.id,
          sourceType: 'interview',
          sourceId: schedule.id,
        },
      },
    });
    try {
      await withCalendarClient(conn, async (cal) => {
        if (cancelled && existing?.googleEventId) {
          await cal.events.delete({ calendarId: conn.appCalendarId!, eventId: existing.googleEventId });
          return;
        }
        if (existing?.googleEventId) {
          await cal.events.patch({
            calendarId: conn.appCalendarId!,
            eventId: existing.googleEventId,
            requestBody: body as any,
          });
        } else if (!cancelled) {
          const inserted = await cal.events.insert({
            calendarId: conn.appCalendarId!,
            requestBody: body as any,
          });
          if (!inserted.data.id) return;
          await prisma.calendarEventLink.upsert({
            where: {
              connectionId_sourceType_sourceId: {
                connectionId: conn.id,
                sourceType: 'interview',
                sourceId: schedule.id,
              },
            },
            create: {
              connectionId: conn.id,
              userId: conn.userId,
              sourceType: 'interview',
              sourceId: schedule.id,
              googleEventId: inserted.data.id,
              contentHash,
              lastPushedAt: new Date(),
              status: 'synced',
            },
            update: {
              googleEventId: inserted.data.id,
              contentHash,
              lastPushedAt: new Date(),
              status: 'synced',
            },
          });
          synced += 1;
          return;
        }
        if (existing) {
          await prisma.calendarEventLink.update({
            where: { id: existing.id },
            data: { contentHash, lastPushedAt: new Date(), status: cancelled ? 'orphaned' : 'synced' },
          });
        }
        synced += 1;
      });
    } catch (err) {
      console.error('[recruitment] calendar sync failed', conn.userId, err);
    }
  }

  await prisma.interviewSchedule.update({
    where: { id: schedule.id },
    data: { calendarSynced: connections.length === 0 || synced > 0 },
  });
  return true;
}
