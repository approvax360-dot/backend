import prisma from '../database';
import { AuthRequest } from '../middleware/auth';
import {
  buildTaskOrganizationFilter,
  buildTaskOrganizationFilterV2,
} from './organizationFilter';
import { getQueryMode } from './featureFlags';

/** Pending reminder badge count — uses ReminderInstance when available, else Task fields. */
export async function countPendingRemindersForUser(
  req: AuthRequest,
  userId: string,
): Promise<number> {
  const taskOrgFilter =
    getQueryMode('task') === 'v2'
      ? buildTaskOrganizationFilterV2(req)
      : await buildTaskOrganizationFilter(req);

  const reminderDelegate = (prisma as unknown as { reminderInstance?: { count: Function } })
    .reminderInstance;

  if (reminderDelegate?.count) {
    try {
      return await reminderDelegate.count({
        where: {
          status: 'pending',
          sentToUserId: userId,
          ...(Object.keys(taskOrgFilter).length > 0 ? { task: taskOrgFilter } : {}),
        },
      });
    } catch (err) {
      console.warn('[reminders] reminderInstance unavailable, using task fallback:', err);
    }
  }

  return prisma.task.count({
    where: {
      assigneeId: userId,
      lastReminderSentAt: { not: null },
      reminderAcknowledgedAt: null,
      AND: [{ reminderType: { not: 'none' } }, { reminderType: { not: null } }],
      ...taskOrgFilter,
    },
  });
}
