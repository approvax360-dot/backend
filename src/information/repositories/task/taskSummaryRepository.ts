import prisma from '../../../database';
import { AuthRequest } from '../../../middleware/auth';
import { buildTaskListWhere } from '../../../utils/taskListQuery';
import { TASK_SUMMARY_CONTRACT } from '../../contracts/taskSummary.contract';
import type { TaskListOrder } from '../../../services/userTaskPrefs';

const SLIM_TASK_SELECT = {
  id: true,
  title: true,
  status: true,
  priority: true,
  approvalType: true,
  requiresResubmission: true,
  startDate: true,
  dueDate: true,
  updatedAt: true,
  creatorId: true,
  assigneeId: true,
  organizationId: true,
  departmentId: true,
  parentTaskId: true,
  recurrenceType: true,
  reminderType: true,
  lastReminderSentAt: true,
  reminderAcknowledgedAt: true,
  project: { select: { id: true, name: true, color: true } },
  folder: { select: { id: true, name: true, color: true } },
  flag: { select: { id: true, name: true, color: true } },
  _count: {
    select: {
      subtasks: true,
      comments: true,
      attachments: true,
    },
  },
} as const;

export type TaskSummaryListParams = {
  page: number;
  pageSize: number;
  order?: TaskListOrder;
};

export async function findTaskSummaryPage(
  req: AuthRequest,
  params: TaskSummaryListParams,
): Promise<{ rows: Awaited<ReturnType<typeof fetchTaskRows>>; total: number }> {
  const where = await buildTaskListWhere(req);
  const pageSize = Math.min(
    params.pageSize || TASK_SUMMARY_CONTRACT.defaultPageSize,
    TASK_SUMMARY_CONTRACT.maxPageSize,
  );
  const page = Math.max(1, params.page);
  const skip = (page - 1) * pageSize;

  const [total, rows] = await Promise.all([
    prisma.task.count({ where }),
    fetchTaskRows(where, skip, pageSize, params.order),
  ]);

  return { rows, total };
}

async function fetchTaskRows(
  where: Record<string, unknown>,
  skip: number,
  take: number,
  order: TaskListOrder = 'default',
) {
  const rows = await prisma.task.findMany({
    where,
    skip,
    take,
    select: SLIM_TASK_SELECT,
    orderBy: order === 'oldest' ? [{ createdAt: 'asc' }] : [{ dueDate: 'asc' }, { updatedAt: 'desc' }],
  });

  // Hydrate creator/assignee separately — some tasks reference deleted users and
  // Prisma throws if a required relation select returns null.
  const userIds = new Set<string>();
  for (const row of rows) {
    userIds.add(row.creatorId);
    if (row.assigneeId) userIds.add(row.assigneeId);
  }

  const users =
    userIds.size > 0
      ? await prisma.user.findMany({
          where: { id: { in: [...userIds] } },
          select: {
            id: true,
            name: true,
            email: true,
            department: { select: { id: true, name: true } },
          },
        })
      : [];
  const userById = new Map(users.map((u) => [u.id, u]));

  return rows.map((row) => ({
    ...row,
    creator: userById.get(row.creatorId) ?? null,
    assignee: row.assigneeId ? (userById.get(row.assigneeId) ?? null) : null,
  }));
}

export async function findLatestCommentsByTaskIds(taskIds: string[]) {
  if (taskIds.length === 0) return [];
  return prisma.comment.findMany({
    where: { taskId: { in: taskIds } },
    distinct: ['taskId'],
    select: {
      id: true,
      taskId: true,
      content: true,
      createdAt: true,
      user: { select: { id: true, name: true, email: true } },
    },
    orderBy: { createdAt: 'desc' },
  });
}

export async function countPendingApproversByTaskIds(
  taskIds: string[],
): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (taskIds.length === 0) return map;

  const rows = await prisma.taskApprover.findMany({
    where: { taskId: { in: taskIds }, status: 'pending' },
    select: { taskId: true },
  });

  for (const row of rows) {
    map.set(row.taskId, (map.get(row.taskId) ?? 0) + 1);
  }
  return map;
}
