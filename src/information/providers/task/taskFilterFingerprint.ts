import { AuthRequest } from '../../../middleware/auth';

/**
 * Fingerprint of every query param that changes task list / focus WHERE clauses.
 * Summary and focus MUST use the same function so cache keys stay aligned.
 */
export function taskFilterFingerprint(req: AuthRequest): string {
  const q = req.query;
  const parts = [
    q.status,
    q.assigneeId,
    q.creatorId,
    q.projectId,
    q.folderId,
    q.departmentId,
    q.showOverdueOnly,
    q.showParentRecurringOnly,
    q.showChildTasksOnly,
    q.showPendingRemindersOnly,
    q.showNeedsAttentionOnly,
    q.showCompletedThisMonthOnly,
    q.dueDateFrom,
    q.dueDateTo,
    q.search,
    q.meMode,
  ];
  return parts.map((p) => JSON.stringify(p ?? '')).join('|');
}
