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
} as const;

type PageCountMaps = {
  subtasks: Map<string, number>;
  comments: Map<string, number>;
  attachments: Map<string, number>;
};

function countById(rows: Array<Record<string, unknown>>, key: string): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of rows) {
    const id = row[key];
    if (typeof id !== 'string' || !id) continue;
    map.set(id, (map.get(id) ?? 0) + 1);
  }
  return map;
}

/**
 * Count child rows for the current page only. Leaving `_count` on the list
 * query makes Mongo do relation lookups as part of the same task scan.
 */
async function loadPageCounts(taskIds: string[]): Promise<PageCountMaps> {
  if (taskIds.length === 0) {
    return { subtasks: new Map(), comments: new Map(), attachments: new Map() };
  }
  const [subtasks, comments, attachments] = await Promise.all([
    prisma.subtask.findMany({
      where: { parentTaskId: { in: taskIds } },
      select: { parentTaskId: true },
    }),
    prisma.comment.findMany({
      where: { taskId: { in: taskIds } },
      select: { taskId: true },
    }),
    prisma.attachment.findMany({
      where: { taskId: { in: taskIds } },
      select: { taskId: true },
    }),
  ]);
  return {
    subtasks: countById(subtasks, 'parentTaskId'),
    comments: countById(comments, 'taskId'),
    attachments: countById(attachments, 'taskId'),
  };
}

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
    orderBy: order === 'oldest' ? [{ createdAt: 'asc' }] : [{ createdAt: 'desc' }],
  });

  const taskIds = rows.map((row) => row.id);

  // Hydrate creator/assignee separately — some tasks reference deleted users and
  // Prisma throws if a required relation select returns null.
  const userIds = new Set<string>();
  for (const row of rows) {
    userIds.add(row.creatorId);
    if (row.assigneeId) userIds.add(row.assigneeId);
  }

  const [users, counts] = await Promise.all([
    userIds.size > 0
      ? prisma.user.findMany({
          where: { id: { in: [...userIds] } },
          select: {
            id: true,
            name: true,
            email: true,
            department: { select: { id: true, name: true } },
          },
        })
      : Promise.resolve([]),
    loadPageCounts(taskIds),
  ]);
  const userById = new Map(users.map((u) => [u.id, u]));

  return rows.map((row) => ({
    ...row,
    creator: userById.get(row.creatorId) ?? null,
    assignee: row.assigneeId ? (userById.get(row.assigneeId) ?? null) : null,
    _count: {
      subtasks: counts.subtasks.get(row.id) ?? 0,
      comments: counts.comments.get(row.id) ?? 0,
      attachments: counts.attachments.get(row.id) ?? 0,
    },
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
