import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import {
  buildTaskOrganizationFilter,
  buildTaskOrganizationFilterV2,
  getOrganizationUserIds,
} from './organizationFilter';
import { buildTaskAccessFilter } from './taskAccessFilter';
import { getQueryMode } from './featureFlags';
import { utcDayBounds, utcMonthStart } from '../information/utils/dueDateAttention';
import { buildActiveNotOverdueExemptWhere } from '../information/utils/overdueStatus';

export const isQueryParamTrue = (value: unknown): boolean => {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return false;
};

/**
 * Builds the Prisma where clause used by getTasks and exportTasks so filters stay in sync.
 */
export async function buildTaskListWhere(req: AuthRequest): Promise<Record<string, unknown>> {
  const {
    status,
    assigneeId,
    creatorId,
    projectId,
    folderId,
    departmentId,
    showOverdueOnly,
    showParentRecurringOnly,
    showChildTasksOnly,
    showPendingRemindersOnly,
    showNeedsAttentionOnly,
    showCompletedThisMonthOnly,
    dueDateFrom,
    dueDateTo,
    search,
    meMode,
  } = req.query;

  const accessFilter = await buildTaskAccessFilter(req);
  const where: Record<string, unknown> = {};

  if (status) {
    if (Array.isArray(status)) {
      const statusArray = status.map((s) => String(s)).filter((s) => s !== '');
      if (statusArray.includes('completed')) {
        where.status = { in: statusArray };
      } else {
        const filteredStatus = statusArray.filter((s: string) => s !== 'completed');
        where.status = filteredStatus.length > 0 ? { in: filteredStatus } : { not: 'completed' };
      }
    } else {
      const statusStr = String(status);
      where.status = statusStr === 'completed' ? statusStr : statusStr;
    }
  } else {
    where.status = { not: 'completed' };
  }

  if (assigneeId) {
    if (Array.isArray(assigneeId)) {
      const ids = assigneeId.map(String).filter(Boolean);
      if (ids.length > 0) where.assigneeId = { in: ids };
    } else {
      where.assigneeId = assigneeId;
    }
  }
  if (creatorId) {
    if (Array.isArray(creatorId)) {
      const ids = creatorId.map(String).filter(Boolean);
      if (ids.length > 0) where.creatorId = { in: ids };
    } else {
      where.creatorId = creatorId;
    }
  }
  if (projectId) where.projectId = projectId;
  if (folderId) where.folderId = folderId;
  if (departmentId) {
    if (Array.isArray(departmentId)) {
      const ids = departmentId.map(String).filter(Boolean);
      if (ids.length > 0) where.departmentId = { in: ids };
    } else {
      where.departmentId = departmentId;
    }
  }

  const additionalFilters: Record<string, unknown>[] = [];

  if (isQueryParamTrue(meMode) && req.user?.userId) {
    const myId = req.user.userId;

    let requestedAssigneeIds: string[] = [];
    if (assigneeId) {
      if (Array.isArray(assigneeId)) {
        requestedAssigneeIds = assigneeId.map((a) => String(a)).filter(Boolean);
      } else {
        requestedAssigneeIds = [String(assigneeId)];
      }
    }
    let requestedCreatorIds: string[] = [];
    if (creatorId) {
      requestedCreatorIds = Array.isArray(creatorId)
        ? creatorId.map((c) => String(c)).filter(Boolean)
        : [String(creatorId)];
    }

    const viewingSomeoneElseAsAssignee =
      requestedAssigneeIds.length > 0 && !requestedAssigneeIds.every((id) => id === myId);
    const viewingSomeoneElseAsCreator =
      requestedCreatorIds.length > 0 && !requestedCreatorIds.every((id) => id === myId);

    if (!viewingSomeoneElseAsAssignee && !viewingSomeoneElseAsCreator) {
      delete where.creatorId;
      where.assigneeId = myId;
    }
  }

  if (search && typeof search === 'string' && search.trim().length > 0) {
    const searchTerm = search.trim();
    const matchingUsers = await prisma.user.findMany({
      where: {
        organizationId: req.user?.organizationId || undefined,
        OR: [
          { name: { contains: searchTerm, mode: 'insensitive' } },
          { email: { contains: searchTerm, mode: 'insensitive' } },
        ],
      },
      select: { id: true },
    });
    const matchingUserIds = matchingUsers.map((u) => u.id);

    additionalFilters.push({
      OR: [
        { title: { contains: searchTerm, mode: 'insensitive' } },
        { description: { contains: searchTerm, mode: 'insensitive' } },
        ...(matchingUserIds.length > 0 ? [{ assigneeId: { in: matchingUserIds } }] : []),
      ],
    });
  }

  if (isQueryParamTrue(showOverdueOnly)) {
    const { todayStart } = utcDayBounds();
    // Must mirror the "Overdue" focus-card bucket (workspaceFocusRepository) exactly —
    // checks the task's OWN due date/status only, so the card count and the filtered
    // list total always agree. Workflow-held statuses (pending_approval, on_hold, etc.)
    // are exempt, same as the Overdue status badge.
    additionalFilters.push({
      OR: [
        { status: 'overdue' },
        {
          AND: [{ dueDate: { lt: todayStart } }, buildActiveNotOverdueExemptWhere()],
        },
      ],
    });
  }

  if (isQueryParamTrue(showParentRecurringOnly)) {
    additionalFilters.push({
      AND: [
        { OR: [{ parentTaskId: null }, { parentTaskId: { isSet: false } }] },
        { recurrenceType: { not: null } },
        { recurrenceType: { not: 'none' } },
      ],
    });
  }

  if (isQueryParamTrue(showChildTasksOnly)) {
    additionalFilters.push({
      AND: [
        { parentTaskId: { not: null } },
        { parentTaskId: { isSet: true } },
      ],
    });
  }

  if (dueDateFrom || dueDateTo) {
    const dueDateFilter: Record<string, unknown> = {};
    if (dueDateFrom && typeof dueDateFrom === 'string') {
      dueDateFilter.gte = new Date(`${dueDateFrom}T00:00:00.000Z`);
    }
    if (dueDateTo && typeof dueDateTo === 'string') {
      dueDateFilter.lte = new Date(`${dueDateTo}T23:59:59.999Z`);
    }
    if (Object.keys(dueDateFilter).length > 0) {
      additionalFilters.push({ dueDate: dueDateFilter });
    }
  }

  if (isQueryParamTrue(showPendingRemindersOnly)) {
    additionalFilters.push({
      AND: [
        { reminderType: { not: 'none' } },
        { reminderType: { not: null } },
        { lastReminderSentAt: { not: null } },
        { reminderAcknowledgedAt: null },
      ],
    });
  }

  if (isQueryParamTrue(showCompletedThisMonthOnly)) {
    const monthStart = utcMonthStart();
    delete where.status;
    additionalFilters.push({
      AND: [{ status: 'completed' }, { updatedAt: { gte: monthStart } }],
    });
  }

  if (isQueryParamTrue(showNeedsAttentionOnly)) {
    const { todayStart, todayEnd } = utcDayBounds();
    const activeNotCompleted = { status: { notIn: ['completed', 'approved'] } };
    additionalFilters.push({
      OR: [
        { status: 'overdue' },
        { status: 'pending_approval' },
        {
          requiresResubmission: true,
          status: { in: ['changes_requested', 'rejected'] },
        },
        {
          AND: [
            { dueDate: { gte: todayStart, lte: todayEnd } },
            activeNotCompleted,
          ],
        },
        {
          AND: [{ dueDate: { lt: todayStart } }, buildActiveNotOverdueExemptWhere()],
        },
      ],
    });
  }

  if (additionalFilters.length > 0) {
    where.AND = where.AND || [];
    (where.AND as unknown[]).push(...additionalFilters);
  }

  // Filters common to both the legacy and V2 scoping paths (access/RBAC + the
  // business filters assembled above). The ONLY thing the B6 flag changes is the
  // tenant-scoping clause.
  const filterConditions: Record<string, unknown>[] = [];
  if (Object.keys(accessFilter).length > 0) {
    filterConditions.push(accessFilter);
  }

  const whereWithoutAnd = { ...where };
  const andConditions = (whereWithoutAnd.AND as unknown[]) || [];
  delete whereWithoutAnd.AND;

  // ---- B6: per-domain read-path switch (default 'legacy' → no behavior change) ----
  if (getQueryMode('task') === 'v2') {
    // NEW path: single indexed equality on Task.organizationId. Drops both the
    // legacy OR-across-relations filter AND the creatorId IN [org users] clause.
    // Super admins → buildTaskOrganizationFilterV2 returns {} (bypass preserved).
    const v2OrgFilter = buildTaskOrganizationFilterV2(req);
    if (Object.keys(v2OrgFilter).length > 0) {
      filterConditions.push(v2OrgFilter);
    }
    if (Object.keys(whereWithoutAnd).length > 0) {
      filterConditions.push(whereWithoutAnd);
    }
    if (andConditions.length > 0) {
      filterConditions.push({ AND: andConditions });
    }
    return { AND: filterConditions };
  }

  // ---- LEGACY (and 'shadow', which serves legacy) path ----
  const orgTaskFilter = await buildTaskOrganizationFilter(req);
  if (Object.keys(orgTaskFilter).length > 0) {
    filterConditions.push(orgTaskFilter);
  }
  if (Object.keys(whereWithoutAnd).length > 0) {
    filterConditions.push(whereWithoutAnd);
  }
  if (andConditions.length > 0) {
    filterConditions.push({ AND: andConditions });
  }

  const orgUserIds = await getOrganizationUserIds(req);
  const existingUserIds =
    orgUserIds.length > 0
      ? await prisma.user.findMany({
          where: { id: { in: orgUserIds } },
          select: { id: true },
        })
      : await prisma.user.findMany({
          select: { id: true },
        });
  const userIdSet = new Set(existingUserIds.map((u) => u.id));

  return {
    AND: [
      ...filterConditions,
      {
        creatorId: {
          in: Array.from(userIdSet),
        },
      },
    ],
  };
}
