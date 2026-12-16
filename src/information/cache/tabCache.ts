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
} as const;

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
}

export function invalidateLookupUsersForOrg(
  organizationId: string | null | undefined,
): void {
  invalidateOrgNamespace(TAB_NS.lookupUsers, organizationId);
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
}
