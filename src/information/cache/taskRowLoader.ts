/**
 * Shared task rows, batched across users.
 *
 * Callers resolve the ids a user may see with their own access-filtered query; the
 * heavy row (relations, subtasks, latest comment, pending approver count) comes from
 * here so concurrent users viewing overlapping tasks cost one `id IN (...)` query.
 * Access is never decided from these rows.
 */

import prisma from '../../database';
import { createBatchLoader } from '../../utils/batchLoader';

export const TASK_LIST_ROW_SELECT = {
  id: true,
  title: true,
  description: true,
  creatorId: true,
  assigneeId: true,
  assigneeType: true,
  departmentId: true,
  projectId: true,
  folderId: true,
  amount: true,
  approvalType: true,
  approvalTemplateId: true,
  status: true,
  statusId: true,
  priority: true,
  flagId: true,
  requiresResubmission: true,
  rejectionReason: true,
  subtasksReviewed: true,
  // subtasksReviewedAt: excluded - read via raw MongoDB (mixed string / date storage)
  subtasksReviewedBy: true,
  startDate: true,
  dueDate: true,
  recurrenceType: true,
  recurrenceRule: true,
  nextRecurrenceDate: true,
  parentTaskId: true,
  recurrenceActive: true,
  reminderType: true,
  reminderFrequency: true,
  reminderRule: true,
  reminderStartDate: true,
  reminderEndDate: true,
  nextReminderDate: true,
  lastReminderSentAt: true,
  reminderAcknowledgedAt: true,
  reminderCount: true,
  sourceDocumentId: true,
  sourceAgendaItemId: true,
  duplicatedFromTaskId: true,
  createdAt: true,
  updatedAt: true,
  creator: { select: { id: true, name: true, email: true } },
  assignee: {
    select: {
      id: true,
      name: true,
      email: true,
      department: { select: { id: true, name: true } },
    },
  },
  department: true,
  flag: { select: { id: true, name: true, color: true } },
  project: { select: { id: true, name: true, color: true } },
  folder: { select: { id: true, name: true, color: true } },
  approvers: {
    select: {
      id: true,
      levelOrder: true,
      status: true,
      approver: { select: { id: true, name: true, email: true } },
    },
  },
  subtasks: {
    select: {
      id: true,
      title: true,
      description: true,
      status: true,
      startDate: true,
      dueDate: true,
      completedAt: true,
      priority: true,
      estimatedHours: true,
      orderIndex: true,
      updatedAt: true,
      createdAt: true,
      assignee: {
        select: {
          id: true,
          name: true,
          email: true,
          departmentId: true,
          department: { select: { id: true, name: true } },
        },
      },
      createdBy: { select: { id: true, name: true, email: true } },
      comments: {
        select: {
          id: true,
          content: true,
          createdAt: true,
          user: { select: { id: true, name: true, email: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 1,
      },
      _count: { select: { comments: true } },
    },
    orderBy: { orderIndex: 'asc' },
  },
  _count: {
    select: {
      approvers: true,
      comments: true,
      childTasks: true,
      subtasks: true,
    },
  },
} as const;

export function taskDetailSelect(overviewOnly: boolean) {
  const heavy = overviewOnly
    ? {}
    : {
        comments: {
          include: { user: { select: { id: true, name: true, email: true } } },
          orderBy: { createdAt: 'desc' as const },
        },
        attachments: {
          include: { user: { select: { id: true, name: true, email: true } } },
          orderBy: { createdAt: 'desc' as const },
        },
        checklistItems: {
          include: { user: { select: { id: true, name: true, email: true } } },
          orderBy: { createdAt: 'asc' as const },
        },
      };
  return {
    ...TASK_DETAIL_BASE_SELECT,
    ...heavy,
  };
}

const TASK_DETAIL_BASE_SELECT = {
  id: true,
  title: true,
  description: true,
  creatorId: true,
  assigneeId: true,
  assigneeType: true,
  departmentId: true,
  projectId: true,
  folderId: true,
  amount: true,
  approvalType: true,
  approvalTemplateId: true,
  status: true,
  statusId: true,
  priority: true,
  flagId: true,
  flag: { select: { id: true, name: true, color: true } },
  requiresResubmission: true,
  rejectionReason: true,
  subtasksReviewed: true,
  subtasksReviewedBy: true,
  startDate: true,
  dueDate: true,
  recurrenceType: true,
  recurrenceRule: true,
  nextRecurrenceDate: true,
  parentTaskId: true,
  recurrenceActive: true,
  reminderType: true,
  reminderFrequency: true,
  reminderRule: true,
  reminderStartDate: true,
  reminderEndDate: true,
  nextReminderDate: true,
  lastReminderSentAt: true,
  reminderAcknowledgedAt: true,
  reminderCount: true,
  sourceDocumentId: true,
  sourceAgendaItemId: true,
  duplicatedFromTaskId: true,
  createdAt: true,
  updatedAt: true,
  creator: { select: { id: true, name: true, email: true, organizationId: true } },
  assignee: { select: { id: true, name: true, email: true, organizationId: true } },
  department: { select: { id: true, name: true, organizationId: true } },
  project: { select: { id: true, name: true, color: true, organizationId: true } },
  folder: { select: { id: true, name: true, color: true } },
  approvalTemplate: { include: { stages: { orderBy: { levelOrder: 'asc' as const } } } },
  nodes: {
    include: {
      fromUser: { select: { id: true, name: true, email: true } },
      toUser: { select: { id: true, name: true, email: true } },
    },
    orderBy: { forwardedAt: 'asc' as const },
  },
  approvers: {
    include: { approver: { select: { id: true, name: true, email: true } } },
    orderBy: { levelOrder: 'asc' as const },
  },
  _count: { select: { subtasks: true } },
};

function parseMongoDate(val: any): string | null {
  if (!val) return null;
  try {
    if (typeof val === 'string') return new Date(val).toISOString();
    if (val instanceof Date) return val.toISOString();
    if (val.$date) {
      return typeof val.$date === 'string'
        ? new Date(val.$date).toISOString()
        : new Date(parseInt(val.$date.$numberLong, 10)).toISOString();
    }
  } catch {
    // unparseable legacy value
  }
  return null;
}

/** subtasksReviewedAt for many tasks in one raw read (Prisma can't type the mixed column). */
export async function loadSubtasksReviewedAt(ids: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (!ids.length) return out;
  try {
    const raw: any = await prisma.$runCommandRaw({
      find: 'tasks',
      filter: { _id: { $in: ids } },
      projection: { _id: 1, subtasksReviewedAt: 1 },
      batchSize: ids.length,
    });
    for (const r of raw.cursor?.firstBatch || []) out.set(String(r._id), parseMongoDate(r.subtasksReviewedAt));
  } catch (err) {
    console.error('[task-rows] subtasksReviewedAt read failed:', (err as Error)?.message);
  }
  return out;
}

// Kept loose on purpose: inferring Prisma's payload type for this select exhausts tsc's heap.
export type TaskListRow = Record<string, any> & {
  id: string;
  subtasksReviewedAt: string | null;
  latestComment: {
    id: string;
    content: string;
    createdAt: Date;
    user: { id: string; name: string; email: string } | null;
  } | null;
  pendingApproversCount: number;
};

function fetchListRows(ids: string[]): Promise<Record<string, any>[]> {
  return prisma.task.findMany({ where: { id: { in: ids } }, select: TASK_LIST_ROW_SELECT as any });
}

export const taskListRowLoader = createBatchLoader<TaskListRow>({
  name: 'task-list-row',
  ttlMs: 60_000,
  maxEntries: 8_000,
  batchFn: async (ids) => {
    const [rows, reviewedAt, latestComments, pendingApprovers] = await Promise.all([
      fetchListRows(ids),
      loadSubtasksReviewedAt(ids),
      prisma.comment.findMany({
        where: { taskId: { in: ids } },
        distinct: ['taskId'],
        include: { user: { select: { id: true, name: true, email: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.taskApprover.findMany({
        where: { taskId: { in: ids }, status: 'pending' },
        select: { taskId: true },
      }),
    ]);
    const commentByTask = new Map(latestComments.map((c) => [c.taskId, c]));
    const pendingByTask = new Map<string, number>();
    for (const a of pendingApprovers) pendingByTask.set(a.taskId, (pendingByTask.get(a.taskId) ?? 0) + 1);

    const out = new Map<string, TaskListRow>();
    for (const row of rows) {
      const c = commentByTask.get(row.id);
      out.set(row.id, {
        id: row.id,
        ...row,
        subtasksReviewedAt: reviewedAt.get(row.id) ?? null,
        latestComment: c ? { id: c.id, content: c.content, createdAt: c.createdAt, user: c.user } : null,
        pendingApproversCount: pendingByTask.get(row.id) ?? 0,
      });
    }
    return out;
  },
});

function detailLoader(overviewOnly: boolean) {
  return createBatchLoader<any>({
    name: overviewOnly ? 'task-detail-overview' : 'task-detail-full',
    ttlMs: 30_000,
    maxEntries: overviewOnly ? 2_000 : 500,
    maxBatch: overviewOnly ? 200 : 50,
    batchFn: async (ids) => {
      const [rows, reviewedAt] = await Promise.all([
        prisma.task.findMany({ where: { id: { in: ids } }, select: taskDetailSelect(overviewOnly) as any }) as Promise<any[]>,
        loadSubtasksReviewedAt(ids),
      ]);
      return new Map(rows.map((r: any) => [r.id, { ...r, subtasksReviewedAt: reviewedAt.get(r.id) ?? null }]));
    },
  });
}

export const taskDetailOverviewLoader = detailLoader(true);
export const taskDetailFullLoader = detailLoader(false);

/** Drop one task's shared rows (writer path — must run before the response is read back). */
export function clearTaskRow(taskId: string): void {
  taskListRowLoader.clear(taskId);
  taskDetailOverviewLoader.clear(taskId);
  taskDetailFullLoader.clear(taskId);
}

/** Drop every shared task row — for writes whose affected task ids aren't known up front. */
export function clearAllTaskRows(): void {
  taskListRowLoader.clearAll();
  taskDetailOverviewLoader.clearAll();
  taskDetailFullLoader.clearAll();
}

export function taskRowLoaderStats() {
  return [taskListRowLoader.stats(), taskDetailOverviewLoader.stats(), taskDetailFullLoader.stats()];
}
