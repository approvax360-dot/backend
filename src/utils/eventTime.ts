import { fromZonedTime, toZonedTime, formatInTimeZone } from 'date-fns-tz';

export const DEFAULT_TIMEZONE = process.env.DEFAULT_TIMEZONE || 'Asia/Kolkata';

/** "2 hours" | "90 min" | "1.5" → minutes (default 60). */
export const parseDurationMinutes = (duration?: string | null): number => {
  if (!duration) return 60;
  const hours = duration.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hour)/i);
  if (hours) return Math.round(parseFloat(hours[1]) * 60);
  const mins = duration.match(/(\d+)\s*(?:m|min)/i);
  if (mins) return parseInt(mins[1], 10);
  const bare = duration.match(/^(\d+(?:\.\d+)?)$/);
  if (bare) {
    const n = parseFloat(bare[1]);
    return n < 10 ? Math.round(n * 60) : Math.round(n);
  }
  return 60;
};

const pad2 = (n: number): string => String(n).padStart(2, '0');

export interface EventWindow {
  startAt: Date;
  endAt: Date;
  timezone: string;
}

/**
 * Resolve a meeting's canonical UTC start/end from date + time + duration + timezone.
 * meetingDate is stored as UTC midnight for the calendar date.
 */
export const resolveEventWindow = (
  meetingDate: Date | null | undefined,
  meetingTime: string | null | undefined,
  durationStr: string | null | undefined,
  timezone?: string | null,
): EventWindow | null => {
  if (!meetingDate || isNaN(meetingDate.getTime())) return null;

  const tz = timezone || DEFAULT_TIMEZONE;
  const year = meetingDate.getUTCFullYear();
  const month = meetingDate.getUTCMonth() + 1;
  const day = meetingDate.getUTCDate();

  let hours = 9;
  let minutes = 0;
  if (meetingTime) {
    const m = meetingTime.match(/^(\d{1,2}):(\d{2})/);
    if (m) {
      hours = parseInt(m[1], 10);
      minutes = parseInt(m[2], 10);
    }
  }

  const localIso = `${year}-${pad2(month)}-${pad2(day)}T${pad2(hours)}:${pad2(minutes)}:00`;
  const startAt = fromZonedTime(localIso, tz);
  const durationMin = parseDurationMinutes(durationStr);
  const endAt = new Date(startAt.getTime() + durationMin * 60000);

  return { startAt, endAt, timezone: tz };
};

export const formatDurationString = (minutes: number): string => {
  if (minutes >= 60 && minutes % 60 === 0) {
    const h = minutes / 60;
    return h === 1 ? '1 hour' : `${h} hours`;
  }
  return `${minutes} min`;
};

export interface MeetingScheduleFields {
  meetingDate: Date;
  meetingTime: string;
  meetingDuration: string;
  meetingTimezone: string;
}

/** Map UTC instants back to ApprovaX meeting schedule fields in the given timezone. */
export const eventWindowToMeetingFields = (
  startAt: Date,
  endAt: Date,
  timezone?: string | null,
): MeetingScheduleFields => {
  const tz = timezone || DEFAULT_TIMEZONE;
  const zonedStart = toZonedTime(startAt, tz);
  const meetingDate = new Date(
    Date.UTC(zonedStart.getFullYear(), zonedStart.getMonth(), zonedStart.getDate()),
  );
  const meetingTime = `${pad2(zonedStart.getHours())}:${pad2(zonedStart.getMinutes())}`;
  const durationMin = Math.max(15, Math.round((endAt.getTime() - startAt.getTime()) / 60000));
  return {
    meetingDate,
    meetingTime,
    meetingDuration: formatDurationString(durationMin),
    meetingTimezone: tz,
  };
};

/** RFC3339 with offset for Google Calendar API dateTime fields. */
export const toGoogleDateTime = (instant: Date, timezone: string): string =>
  formatInTimeZone(instant, timezone, "yyyy-MM-dd'T'HH:mm:ssXXX");
