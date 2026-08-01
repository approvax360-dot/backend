import { cache, buildCacheKey } from '../../../utils/cacheProvider';

const TASK_SUMMARY_NS = 'task-summary';
const WORKSPACE_FOCUS_NS = 'workspace-focus';

/**
 * Drop cached task list and workspace focus cards for everyone in the org.
 * Call after any mutation that changes task.status (approve, reject, complete, etc.).
 */
export function invalidateTaskListCachesForOrg(
  organizationId: string | null | undefined,
): void {
  cache.deleteByPrefix(buildCacheKey(TASK_SUMMARY_NS, organizationId));
  cache.deleteByPrefix(buildCacheKey(WORKSPACE_FOCUS_NS, organizationId));
}
