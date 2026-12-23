/**
 * Tab / module cache namespaces + invalidation helpers.
 * All modules share moduleReadCache (7d TTL, LRU, sliding refresh).
 */

import {
  buildCacheKey,
  fingerprintQuery,
  moduleReadCache,
} from '../../utils/moduleReadCache';
import { clearAllTaskRows } from './taskRowLoader';

export const TAB_NS = {
  taskSummary: 'task-summary',
  workspaceFocus: 'workspace-focus',
  waitingOn: 'waiting-on',
  approvalsPending: 'approval-attention-pending',
  approvalsCount: 'approval-bucket-count',
  approvalsList: 'approval-bucket',
  meetingsHome: 'meetings-home',
  meetingsList: 'meetings-list',
  meetingsCalendar: 'meetings-calendar',
  infoDeskInbox: 'infodesk-inbox',
  infoDeskDrafts: 'infodesk-drafts',
  notesList: 'notes-list',
  chequesList: 'cheques-list',
  remindersList: 'reminders-list',
  /** Slim org lookups used by create-task / forms (Phase 1 speed). */
  lookupUsers: 'lookup-users',
  lookupProjects: 'lookup-projects',
  lookupDepartments: 'lookup-departments',
  /** Who-can-see-what filter per user (approver / subtask / department rules). */
  taskAccess: 'task-access',
  taskCounts: 'task-counts',
  orgUserIds: 'org-user-ids',
  docInvitations: 'doc-invitations',
  notifUnread: 'notif-unread',
} as const;

/** Safety expiry for data that can also change outside HTTP writes (cron jobs, scripts). */
export const SHORT_TTL_MS = 2 * 60 * 1000;

export { moduleReadCache, fingerprintQuery, buildCacheKey };

export function invalidateOrgNamespace(
  namespace: string,
  organizationId: string | null | undefined,
): number {
  return moduleReadCache.deleteByPrefix(buildCacheKey(namespace, organizationId));
}

export function invalidateUserNamespace(
  namespace: string,
  organizationId: string | null | undefined,
  userId: string,
): number {
  return moduleReadCache.deleteByPrefix(
    buildCacheKey(namespace, organizationId, userId),
  );
}

/** Per-user task views; key layout `ns:org:user:...`. */
export const USER_TASK_NAMESPACES = [
  TAB_NS.taskSummary,
  TAB_NS.workspaceFocus,
  TAB_NS.waitingOn,
  TAB_NS.taskAccess,
  TAB_NS.taskCounts,
] as const;

/**
 * Tasks tab for everyone in the org: soft — entries keep serving and reload through the
 * bounded background queue. The writer and the people a task is about are hard-refreshed
 * separately by writeFanout, so their next read is exact.
 */
export function invalidateTaskListCachesForOrg(
  organizationId: string | null | undefined,
  opts: { refresh?: boolean } = {},
): void {
  // Controllers only mark; writeFanout's debounced org pass does one paced reload per burst.
  for (const ns of USER_TASK_NAMESPACES) {
    moduleReadCache.markStaleByPrefix(`${buildCacheKey(ns, organizationId)}:`, { refresh: opts.refresh });
  }
}

/** Hard: next read for this user waits for the DB (the writer / assignee / approver path). */
export function invalidateTaskCachesForUser(
  organizationId: string | null | undefined,
  userId: string,
): void {
  for (const ns of USER_TASK_NAMESPACES) {
    moduleReadCache.deleteByPrefix(buildCacheKey(ns, organizationId, userId));
  }
  invalidateApprovalBucketForUser(userId, organizationId);
}

/** Visibility rules changed (access rights, departments, users): nobody may keep a stale filter. */
export function invalidateTaskAccessForOrg(organizationId: string | null | undefined): void {
  invalidateOrgNamespace(TAB_NS.taskAccess, organizationId);
}

/** After background jobs (recurring, overdue, reminders) that change tasks across every org. */
export function invalidateAllTaskCaches(): void {
  clearAllTaskRows();
  for (const ns of USER_TASK_NAMESPACES) {
    moduleReadCache.markStaleByPrefix(`${ns}:`, { refresh: true });
  }
  invalidateApprovalBucketsAll();
}

/** Approval counts/lists for every user — soft; approvers of a changed task are hard-refreshed by writeFanout. */
export function invalidateApprovalBucketsAll(): void {
  moduleReadCache.markStaleByPrefix(`${TAB_NS.approvalsCount}:`, { refresh: true });
  moduleReadCache.markStaleByPrefix(`${TAB_NS.approvalsList}:`, { refresh: true });
  moduleReadCache.markStaleByPrefix(`${TAB_NS.approvalsPending}:`, { refresh: true });
}

export function invalidateDocInvitationsForOrg(organizationId: string | null | undefined): void {
  invalidateOrgNamespace(TAB_NS.docInvitations, organizationId);
}

/** Snagger board/counts per project; snag writes also arrive via task routes, so both clear it. */
export const SNAG_PROJECT_PREFIX = 'snag-project:';
export const snagProjectCacheKey = (projectId: string) => `${SNAG_PROJECT_PREFIX}${projectId}`;

/** Notifications are created from many services without an org at hand, so key by user only. */
export const notifUnreadKey = (userId: string) => `${TAB_NS.notifUnread}:${userId}`;

export function invalidateNotifUnreadForUser(userId: string): void {
  moduleReadCache.delete(notifUnreadKey(userId));
}

/** Approvals tab (user-scoped — other users' buckets may also need wipe on org mutations). */
export function invalidateApprovalBucketForUser(
  userId: string,
  organizationId: string | null | undefined,
): void {
  moduleReadCache.delete(buildCacheKey(TAB_NS.approvalsCount, null, userId));
  moduleReadCache.deleteByPrefix(
    buildCacheKey(TAB_NS.approvalsList, organizationId, userId),
  );
  moduleReadCache.deleteByPrefix(
    buildCacheKey(TAB_NS.approvalsPending, organizationId, userId),
  );
  // Admin scope=all view is shared per org; any approver change makes it stale.
  moduleReadCache.deleteByPrefix(
    buildCacheKey(TAB_NS.approvalsPending, organizationId, 'scope-all'),
  );
}

/** Meetings tab lists/home/calendar for whole org. */
export function invalidateMeetingsCachesForOrg(
  organizationId: string | null | undefined,
): void {
  invalidateOrgNamespace(TAB_NS.meetingsHome, organizationId);
  invalidateOrgNamespace(TAB_NS.meetingsList, organizationId);
  invalidateOrgNamespace(TAB_NS.meetingsCalendar, organizationId);
}

/** InfoDesk inbox + drafts. */
export function invalidateInfoDeskCachesForOrg(
  organizationId: string | null | undefined,
): void {
  invalidateOrgNamespace(TAB_NS.infoDeskInbox, organizationId);
  invalidateOrgNamespace(TAB_NS.infoDeskDrafts, organizationId);
}

/** Planner notes list. */
export function invalidateNotesCachesForOrg(
  organizationId: string | null | undefined,
): void {
  invalidateOrgNamespace(TAB_NS.notesList, organizationId);
}

/** Finance cheques list. */
export function invalidateChequesCachesForOrg(
  organizationId: string | null | undefined,
): void {
  invalidateOrgNamespace(TAB_NS.chequesList, organizationId);
}

/** Reminders inbox. */
export function invalidateRemindersCachesForOrg(
  organizationId: string | null | undefined,
): void {
  invalidateOrgNamespace(TAB_NS.remindersList, organizationId);
}

/** Users / projects / departments form lookups. */
export function invalidateLookupCachesForOrg(
  organizationId: string | null | undefined,
): void {
  invalidateOrgNamespace(TAB_NS.lookupUsers, organizationId);
  invalidateOrgNamespace(TAB_NS.lookupProjects, organizationId);
  invalidateOrgNamespace(TAB_NS.lookupDepartments, organizationId);
  invalidateOrgNamespace(TAB_NS.orgUserIds, organizationId);
  invalidateOrgNamespace(TAB_NS.taskAccess, organizationId);
}

export function invalidateLookupUsersForOrg(
  organizationId: string | null | undefined,
): void {
  invalidateOrgNamespace(TAB_NS.lookupUsers, organizationId);
  invalidateOrgNamespace(TAB_NS.orgUserIds, organizationId);
  invalidateOrgNamespace(TAB_NS.taskAccess, organizationId);
}

export function invalidateLookupProjectsForOrg(
  organizationId: string | null | undefined,
): void {
  invalidateOrgNamespace(TAB_NS.lookupProjects, organizationId);
}

export function invalidateLookupDepartmentsForOrg(
  organizationId: string | null | undefined,
): void {
  invalidateOrgNamespace(TAB_NS.lookupDepartments, organizationId);
  invalidateOrgNamespace(TAB_NS.taskAccess, organizationId);
}
