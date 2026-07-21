/**
 * Calendar sync feature configuration.
 * Returns false when env is incomplete — UI hides connect affordances.
 */
export const isCalendarSyncConfigured = (): boolean =>
  Boolean(
    process.env.GOOGLE_CLIENT_ID &&
      process.env.GOOGLE_CLIENT_SECRET &&
      process.env.GOOGLE_OAUTH_REDIRECT_URI &&
      process.env.CALENDAR_TOKEN_KEY &&
      process.env.CALENDAR_TOKEN_KEY.length >= 16,
  );

export const GOOGLE_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.app.created';

export const APPROVAX_CALENDAR_SUMMARY = 'ApprovaX';

export const getPublicApiUrl = (): string =>
  (process.env.PUBLIC_API_URL || `http://localhost:${process.env.PORT || 3001}`).replace(/\/$/, '');

export const getFrontendUrl = (): string =>
  (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '');

export interface ConnectionSettings {
  syncMeetings: boolean;
  syncPlanner: boolean;
}

export const defaultConnectionSettings = (): ConnectionSettings => ({
  syncMeetings: true,
  syncPlanner: true,
});

export const parseConnectionSettings = (raw: string | null | undefined): ConnectionSettings => {
  if (!raw) return defaultConnectionSettings();
  try {
    const parsed = JSON.parse(raw);
    return {
      syncMeetings: parsed.syncMeetings !== false,
      syncPlanner: parsed.syncPlanner !== false,
    };
  } catch {
    return defaultConnectionSettings();
  }
};
