/**
 * Task-module helpers on top of the shared moduleReadCache.
 * Kept for back-compat imports from TaskSummary / WorkspaceFocus / taskListCache.
 */

import {
  buildCacheKey,
  moduleReadCache,
  MODULE_READ_TTL_MS,
  MODULE_READ_SLIDE_WINDOW_MS,
  MODULE_READ_SLIDE_MIN_HITS,
  MODULE_READ_MAX_ENTRIES,
} from '../../../utils/moduleReadCache';
import {
  invalidateTaskListCachesForOrg,
  TAB_NS,
} from '../../cache/tabCache';

export const TASK_SUMMARY_NS = TAB_NS.taskSummary;
export const WORKSPACE_FOCUS_NS = TAB_NS.workspaceFocus;

export const TASK_READ_TTL_MS = MODULE_READ_TTL_MS;
export const TASK_READ_SLIDE_WINDOW_MS = MODULE_READ_SLIDE_WINDOW_MS;
export const TASK_READ_SLIDE_MIN_HITS = MODULE_READ_SLIDE_MIN_HITS;
export const TASK_READ_MAX_ENTRIES = MODULE_READ_MAX_ENTRIES;

/** Shared store (all tabs). */
export const taskReadCache = moduleReadCache;

export function taskSummaryCacheKey(
  organizationId: string | null | undefined,
  userId: string,
  page: number,
  pageSize: number,
  filterFingerprint: string,
): string {
  return buildCacheKey(
    TASK_SUMMARY_NS,
    organizationId,
    userId,
    String(page),
    String(pageSize),
    filterFingerprint,
  );
}

export function workspaceFocusCacheKey(
  organizationId: string | null | undefined,
  userId: string,
  filterFingerprint: string,
): string {
  return buildCacheKey(WORKSPACE_FOCUS_NS, organizationId, userId, filterFingerprint);
}

export function waitingOnCacheKey(
  organizationId: string | null | undefined,
  userId: string,
): string {
  return buildCacheKey(TAB_NS.waitingOn, organizationId, userId);
}

export { invalidateTaskListCachesForOrg };
