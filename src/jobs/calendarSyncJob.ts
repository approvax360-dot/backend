import {
  incrementalSync,
  pollActiveConnections,
  reconcileOrphanedLinks,
  renewExpiringChannels,
} from '../services/calendarSync/inboundSync';
import { isCalendarSyncConfigured } from '../services/calendarSync/config';

/** Register calendar sync cron jobs (in-process, same pattern as snapshot jobs). */
export const registerCalendarSyncCrons = (cron: typeof import('node-cron')): void => {
  if (!isCalendarSyncConfigured()) {
    console.log('[calendarSync] Skipping cron registration — not configured');
    return;
  }

  // Renew Google push channels expiring within 24h
  cron.schedule('0 * * * *', () => {
    renewExpiringChannels().catch((err) =>
      console.error('[calendarSync] renewExpiringChannels:', err),
    );
  });

  // Polling fallback every 15 minutes
  cron.schedule('*/15 * * * *', () => {
    pollActiveConnections().catch((err) =>
      console.error('[calendarSync] pollActiveConnections:', err),
    );
  });

  // Nightly reconcile orphaned mirrors
  cron.schedule('30 4 * * *', () => {
    reconcileOrphanedLinks().catch((err) =>
      console.error('[calendarSync] reconcileOrphanedLinks:', err),
    );
  });

  console.log('[calendarSync] Cron jobs registered');
};
