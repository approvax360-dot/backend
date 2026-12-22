import prisma from '../database';
import { AuthorizedContext } from '../middleware/authorizedContext';
import { authorize } from './authorizationService';
import { ResourceAction, ResourceContext } from './types';
import { taskPolicy } from './policies/taskPolicy';
import { buildCacheKey, moduleReadCache, SHORT_TTL_MS, TAB_NS } from '../information/cache/tabCache';

const getViewAllDepartmentIds = async (ctx: AuthorizedContext): Promise<string[]> => {
  if (!ctx.organizationId || ctx.role === 'admin' || ctx.isSuperAdmin) return [];

  const memberships = await prisma.departmentMembership.findMany({
    where: {
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      accessProfile: {
        capabilities: {
          some: { resourceType: 'task', action: 'view', scope: 'all' },
        },
      },
    },
    include: {
      overrides: {
        where: {
          resourceType: 'task',
          action: 'view',
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
      },
    },
  });

  return memberships
    .filter((membership) => membership.overrides[0]?.scope !== 'none')
    .map((membership) => membership.departmentId);
};

export const buildTaskAccessWhere = async (ctx: AuthorizedContext): Promise<any> => {
  if (ctx.role === 'admin' || ctx.isSuperAdmin) return {};
  return moduleReadCache.getOrLoad(
    buildCacheKey(TAB_NS.taskAccess, ctx.organizationId, ctx.userId, ctx.role),
    () => loadTaskAccessWhere(ctx),
    { route: 'task-access', orgId: ctx.organizationId },
    SHORT_TTL_MS,
  );
};

const loadTaskAccessWhere = async (ctx: AuthorizedContext): Promise<any> => {
  const [approverTaskIds, assignedSubtaskParents, allDepartmentIds] = await Promise.all([
    prisma.taskApprover.findMany({
      where: { approverUserId: ctx.userId },
      select: { taskId: true },
    }),
    prisma.subtask.findMany({
      where: { assigneeId: ctx.userId },
      select: { parentTaskId: true },
      distinct: ['parentTaskId'],
    }),
    getViewAllDepartmentIds(ctx),
  ]);

  const or: any[] = [
    { creatorId: ctx.userId },
    { assigneeId: ctx.userId },
    { id: { in: approverTaskIds.map((row) => row.taskId) } },
    { id: { in: assignedSubtaskParents.map((row) => row.parentTaskId) } },
  ];

  if (allDepartmentIds.length > 0) {
    or.push({ departmentId: { in: allDepartmentIds } });
  }

  // Preserve the legacy HOD rule until all organizations explicitly replace it.
  if (ctx.role === 'hod') {
    const user = await prisma.user.findUnique({
      where: { id: ctx.userId },
      select: { departmentId: true },
    });
    if (user?.departmentId) {
      const team = await prisma.user.findMany({
        where: { departmentId: user.departmentId, active: true },
        select: { id: true },
      });
      const teamIds = team.map((member) => member.id);
      or.push(
        { departmentId: user.departmentId },
        { creatorId: { in: teamIds } },
        { assigneeId: { in: teamIds } },
      );
    }
  }

  return { OR: or };
};

export const loadTaskResourceContext = async (
  ctx: AuthorizedContext,
  taskId: string,
): Promise<ResourceContext | null> => {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      id: true,
      organizationId: true,
      departmentId: true,
      creatorId: true,
      assigneeId: true,
      projectId: true,
      folderId: true,
      creator: { select: { organizationId: true, departmentId: true } },
      assignee: { select: { organizationId: true, departmentId: true } },
      department: { select: { organizationId: true } },
      project: { select: { organizationId: true } },
      approvers: { select: { approverUserId: true } },
      subtasks: { where: { assigneeId: ctx.userId }, select: { assigneeId: true } },
    },
  });
  if (!task) return null;

  const participantIds: string[] = [];
  if (task.subtasks.length > 0) participantIds.push(ctx.userId);

  if (ctx.role === 'hod') {
    const user = await prisma.user.findUnique({
      where: { id: ctx.userId },
      select: { departmentId: true },
    });
    if (
      user?.departmentId &&
      (task.departmentId === user.departmentId ||
        task.creator.departmentId === user.departmentId ||
        task.assignee?.departmentId === user.departmentId)
    ) {
      participantIds.push(ctx.userId);
    }
  }

  return {
    resourceId: task.id,
    organizationId:
      task.organizationId ??
      task.creator.organizationId ??
      task.assignee?.organizationId ??
      task.department?.organizationId ??
      task.project?.organizationId ??
      null,
    departmentId: task.departmentId,
    creatorId: task.creatorId,
    assigneeId: task.assigneeId,
    approverIds: task.approvers.map((approver) => approver.approverUserId),
    participantIds,
    projectId: task.projectId,
    folderId: task.folderId,
  };
};

export const authorizeTask = async (
  ctx: AuthorizedContext,
  taskId: string,
  action: ResourceAction,
  audit = false,
) => {
  const context = await loadTaskResourceContext(ctx, taskId);
  if (!context) {
    return {
      allowed: false,
      scope: 'none' as const,
      reason: 'Task not found',
      source: 'default_deny' as const,
    };
  }
  return authorize({ subject: ctx, resourceType: 'task', action, context, audit });
};

export const loadSubtaskResourceContext = async (
  subtaskId: string,
): Promise<ResourceContext | null> => {
  const subtask = await prisma.subtask.findUnique({
    where: { id: subtaskId },
    select: {
      id: true,
      organizationId: true,
      createdById: true,
      assigneeId: true,
      parentTask: {
        select: {
          organizationId: true,
          departmentId: true,
          creatorId: true,
          assigneeId: true,
          creator: { select: { organizationId: true } },
        },
      },
    },
  });
  if (!subtask) return null;
  return {
    resourceId: subtask.id,
    organizationId:
      subtask.organizationId ??
      subtask.parentTask.organizationId ??
      subtask.parentTask.creator.organizationId ??
      null,
    departmentId: subtask.parentTask.departmentId,
    creatorId: subtask.createdById,
    assigneeId: subtask.assigneeId,
    parentCreatorId: subtask.parentTask.creatorId,
    parentAssigneeId: subtask.parentTask.assigneeId,
  };
};

export const authorizeSubtask = async (
  ctx: AuthorizedContext,
  subtaskId: string,
  action: ResourceAction,
  audit = false,
) => {
  const context = await loadSubtaskResourceContext(subtaskId);
  if (!context) {
    return {
      allowed: false,
      scope: 'none' as const,
      reason: 'Subtask not found',
      source: 'default_deny' as const,
    };
  }
  return authorize({ subject: ctx, resourceType: 'subtask', action, context, audit });
};

type TaskCapabilityRow = {
  id: string;
  organizationId?: string | null;
  departmentId?: string | null;
  creatorId: string;
  assigneeId?: string | null;
};

export const buildTaskCapabilityMap = async (
  ctx: AuthorizedContext,
  rows: TaskCapabilityRow[],
): Promise<Map<string, { canView: boolean; canEdit: boolean; canDelete: boolean }>> => {
  const result = new Map<string, { canView: boolean; canEdit: boolean; canDelete: boolean }>();
  if (ctx.role === 'admin' || ctx.isSuperAdmin) {
    rows.forEach((row) =>
      result.set(row.id, { canView: true, canEdit: true, canDelete: true }),
    );
    return result;
  }

  const memberships = ctx.organizationId
    ? await prisma.departmentMembership.findMany({
        where: { organizationId: ctx.organizationId, userId: ctx.userId },
        include: {
          accessProfile: {
            include: {
              capabilities: {
                where: { resourceType: 'task', action: { in: ['view', 'edit', 'delete'] } },
              },
            },
          },
          overrides: {
            where: {
              resourceType: 'task',
              action: { in: ['view', 'edit', 'delete'] },
              OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
            },
          },
        },
      })
    : [];
  const membershipByDepartment = new Map(
    memberships.map((membership) => [membership.departmentId, membership]),
  );

  for (const row of rows) {
    const context: ResourceContext = {
      resourceId: row.id,
      organizationId: row.organizationId ?? ctx.organizationId,
      departmentId: row.departmentId,
      creatorId: row.creatorId,
      assigneeId: row.assigneeId,
    };
    const membership = row.departmentId
      ? membershipByDepartment.get(row.departmentId)
      : undefined;
    const allows = (action: 'view' | 'edit' | 'delete'): boolean => {
      const override = membership?.overrides.find((item) => item.action === action);
      const profile = membership?.accessProfile.capabilities.find(
        (item) => item.action === action,
      );
      const scope = override?.scope ?? profile?.scope;
      if (scope === 'all') return true;
      if (scope === 'own') return taskPolicy.isOwn(ctx, action, context);
      if (scope === 'none') return false;
      return taskPolicy.legacyAuthorize(ctx, action, context);
    };
    result.set(row.id, {
      canView: allows('view'),
      canEdit: allows('edit'),
      canDelete: allows('delete'),
    });
  }
  return result;
};
