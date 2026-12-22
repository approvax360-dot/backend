/**
 * Tab / module cache namespaces + invalidation helpers.
 * All modules share moduleReadCache (7d TTL, LRU, sliding refresh).
 */

import {
  buildCacheKey,
  fingerprintQuery,
  moduleReadCache,
} from '../../utils/moduleReadCache';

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

/** Tasks tab: summary + focus + waiting-on. */
export function invalidateTaskListCachesForOrg(
  organizationId: string | null | undefined,
): void {
  invalidateOrgNamespace(TAB_NS.taskSummary, organizationId);
  invalidateOrgNamespace(TAB_NS.workspaceFocus, organizationId);
  invalidateOrgNamespace(TAB_NS.waitingOn, organizationId);
  invalidateOrgNamespace(TAB_NS.taskAccess, organizationId);
  invalidateOrgNamespace(TAB_NS.taskCounts, organizationId);
}

/** After background jobs (recurring, overdue, reminders) that change tasks across every org. */
export function invalidateAllTaskCaches(): void {
  for (const ns of [TAB_NS.taskSummary, TAB_NS.workspaceFocus, TAB_NS.waitingOn, TAB_NS.taskAccess, TAB_NS.taskCounts]) {
    moduleReadCache.deleteByPrefix(`${ns}:`);
  }
  invalidateApprovalBucketsAll();
}

/** Approval counts/lists for every user (the approver is usually not the actor). */
export function invalidateApprovalBucketsAll(): void {
  moduleReadCache.deleteByPrefix(`${TAB_NS.approvalsCount}:`);
  moduleReadCache.deleteByPrefix(`${TAB_NS.approvalsList}:`);
  moduleReadCache.deleteByPrefix(`${TAB_NS.approvalsPending}:`);
}

export function invalidateDocInvitationsForOrg(organizationId: string | null | undefined): void {
  invalidateOrgNamespace(TAB_NS.docInvitations, organizationId);
}

const TASK_WRITE_PREFIXES = [
  '/api/tasks',
  '/api/subtasks',
  '/api/approvals',
  '/api/snag',
  '/api/pcs',
  '/api/access-rights',
  '/api/departments',
  '/api/users',
  '/api/reminders',
  '/api/projects',
  '/api/task-folders',
];

/**
 * Called after every successful write (2xx POST/PUT/PATCH/DELETE), before SSE tells
 * clients to refetch — so the refetch is a fresh miss and the result is cached again.
 */
export function invalidateServerCachesForWrite(
  path: string,
  organizationId: string | null | undefined,
  actorId: string,
): void {
  if (TASK_WRITE_PREFIXES.some((p) => path.startsWith(p))) {
    invalidateTaskListCachesForOrg(organizationId);
    invalidateApprovalBucketsAll();
    moduleReadCache.deleteByPrefix(SNAG_PROJECT_PREFIX);
  }
  if (path.startsWith('/api/documents') || path.startsWith('/api/meetings')) {
    invalidateDocInvitationsForOrg(organizationId);
    invalidateApprovalBucketsAll();
    invalidateOrgNamespace(TAB_NS.taskCounts, organizationId);
  }
  if (path.startsWith('/api/notifications')) {
    invalidateNotifUnreadForUser(actorId);
  }
}

/** Snagger board/counts per project; snag writes also arrive via task routes, so both clear it. */
const SNAG_PROJECT_PREFIX = 'snag-project:';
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
