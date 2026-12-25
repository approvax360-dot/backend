import prisma, { NOT_SNAG_TASK } from '../database';
import { isNextApprover } from '../utils/approvalUtils';

const ORG_WAITING_ON_CAP = 500;

/**
 * Admin scope=all: every active task in the org that sits with someone other than its creator.
 * Same item shape as buildWaitingOnItems; `toUser` is the person currently holding it
 * (assignee, or the next pending approver while in approval).
 */
export async function buildOrgWaitingOnItems(organizationId: string | null | undefined) {
  const tasks = await prisma.task.findMany({
    where: {
      ...(organizationId ? { organizationId } : {}),
      status: { in: ['open', 'in_progress', 'overdue', 'rejected', 'changes_requested', 'pending_approval'] },
    },
    include: {
      creator: { select: { id: true, name: true, email: true } },
      assignee: { select: { id: true, name: true, email: true } },
      department: { select: { id: true, name: true } },
      project: { select: { id: true, name: true, color: true } },
      folder: { select: { id: true, name: true, color: true } },
      approvers: {
        orderBy: { levelOrder: 'asc' },
        select: {
          levelOrder: true,
          status: true,
          approver: { select: { id: true, name: true, email: true } },
        },
      },
    },
    orderBy: { updatedAt: 'desc' },
    take: ORG_WAITING_ON_CAP,
  });

  const items: any[] = [];
  for (const task of tasks) {
    let toUser: { id: string; name: string; email: string } | null = null;
    if (task.status === 'pending_approval') {
      const levels = task.approvers.map((a) => ({ levelOrder: a.levelOrder, status: a.status }));
      const next = task.approvers.find(
        (a) => a.status === 'pending' && isNextApprover({ levelOrder: a.levelOrder, status: a.status }, levels),
      );
      toUser = next?.approver ?? null;
    } else if (task.assignee && task.assignee.id !== task.creatorId) {
      toUser = task.assignee;
    }
    if (!toUser) continue;
    items.push({
      id: `org-${task.id}`,
      task: {
        id: task.id,
        title: task.title,
        status: task.status,
        creator: task.creator,
        assignee: task.assignee,
        department: task.department,
        project: task.project,
        folder: task.folder,
        dueDate: task.dueDate,
        createdAt: task.createdAt,
      },
      forwardedAt: task.updatedAt || task.createdAt,
      toUser,
      forwardedBy: task.creator,
    });
  }
  return items;
}

const USER_BRIEF = { select: { id: true, name: true, email: true } } as const;

const WAITING_TASK_INCLUDE = {
  creator: USER_BRIEF,
  assignee: USER_BRIEF,
  department: { select: { id: true, name: true } },
  project: { select: { id: true, name: true, color: true } },
  folder: { select: { id: true, name: true, color: true } },
} as const;

type Brief = { id: string; name: string; email: string };

/**
 * Personal Waiting On. Light id queries run in parallel first, then every non-completed task is
 * loaded once with its includes; completed history is never hydrated.
 */
export async function buildWaitingOnItems(userId: string) {
  // A rejected task is waiting on its assignee (to resubmit). When the viewer is that
  // assignee, it belongs in their Resubmission bucket, not in their own Waiting On.
  const isOwnRejectedTask = (task: { status: string; assigneeId?: string | null }) =>
    task.status === 'rejected' && task.assigneeId === userId;

  const [myNodes, createdActive, myApproverRows] = await Promise.all([
    // Forwards made by the user — they keep seeing the task even if it was re-forwarded later.
    prisma.taskNode.findMany({
      where: { fromUserId: userId },
      select: { id: true, taskId: true, toUserId: true, forwardedAt: true },
      orderBy: { forwardedAt: 'desc' },
    }),
    prisma.task.findMany({
      where: { creatorId: userId, status: { not: 'completed' } },
      select: { id: true },
    }),
    prisma.taskApprover.findMany({
      where: { approverUserId: userId, status: 'pending' },
      select: { id: true, taskId: true, levelOrder: true, status: true },
    }),
  ]);

  const createdIds = createdActive.map((t) => t.id);
  const approverTaskIds = [...new Set(myApproverRows.map((a) => a.taskId))];
  const allTaskIds = [...new Set([...myNodes.map((n) => n.taskId), ...createdIds, ...approverTaskIds])];

  const [tasks, nodesOnCreated, approverLevels] = await Promise.all([
    allTaskIds.length
      ? prisma.task.findMany({
          where: { id: { in: allTaskIds }, status: { not: 'completed' }, AND: [NOT_SNAG_TASK] },
          include: WAITING_TASK_INCLUDE,
        })
      : Promise.resolve([]),
    createdIds.length
      ? prisma.taskNode.findMany({
          where: { taskId: { in: createdIds } },
          select: { taskId: true, fromUserId: true, toUserId: true, forwardedAt: true },
          orderBy: { forwardedAt: 'desc' },
        })
      : Promise.resolve([]),
    approverTaskIds.length
      ? prisma.taskApprover.findMany({
          where: { taskId: { in: approverTaskIds } },
          select: { taskId: true, levelOrder: true, status: true },
        })
      : Promise.resolve([]),
  ]);

  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const latestNodeByTask = new Map<string, (typeof nodesOnCreated)[number]>();
  for (const n of nodesOnCreated) {
    if (!latestNodeByTask.has(n.taskId)) latestNodeByTask.set(n.taskId, n);
  }

  const userIds = new Set<string>();
  myNodes.forEach((n) => userIds.add(n.toUserId));
  latestNodeByTask.forEach((n) => {
    userIds.add(n.toUserId);
    userIds.add(n.fromUserId);
  });
  const users = userIds.size
    ? await prisma.user.findMany({ where: { id: { in: [...userIds] } }, select: USER_BRIEF.select })
    : [];
  const userById = new Map<string, Brief>(users.map((u) => [u.id, u as Brief]));

  const levelsByTask = new Map<string, { levelOrder: number; status: string }[]>();
  for (const a of approverLevels) {
    const list = levelsByTask.get(a.taskId) || [];
    list.push({ levelOrder: a.levelOrder, status: a.status });
    levelsByTask.set(a.taskId, list);
  }

  const taskView = (task: (typeof tasks)[number]) => ({
    id: task.id,
    title: task.title,
    status: task.status,
    creator: task.creator,
    assignee: task.assignee,
    department: task.department,
    project: task.project,
    folder: task.folder,
    dueDate: task.dueDate,
    createdAt: task.createdAt,
  });

  // Approval bucket for this user (pending_approval AND user is the next approver) is excluded.
  const approvalBucketTaskIds = new Set<string>();
  for (const row of myApproverRows) {
    const task = taskById.get(row.taskId);
    if (!task || task.status !== 'pending_approval') continue;
    const levels = levelsByTask.get(row.taskId) || [];
    if (isNextApprover({ levelOrder: row.levelOrder, status: row.status }, levels)) {
      approvalBucketTaskIds.add(task.id);
    }
  }

  const merged = new Map<string, any>();
  const add = (taskId: string, item: any) => {
    if (!merged.has(taskId) && !approvalBucketTaskIds.has(taskId)) merged.set(taskId, item);
  };

  // 1. Tasks the user forwarded (most recent forward first). Pending approval only for creators.
  for (const node of myNodes) {
    const task = taskById.get(node.taskId);
    if (!task || isOwnRejectedTask(task)) continue;
    if (task.status === 'pending_approval' && task.creator?.id !== userId) continue;
    add(task.id, {
      id: node.id,
      task: taskView(task),
      forwardedAt: node.forwardedAt,
      toUser: task.status === 'rejected' && task.assignee ? task.assignee : userById.get(node.toUserId) || null,
    });
  }

  const created = createdIds
    .map((id) => taskById.get(id))
    .filter((t): t is (typeof tasks)[number] => !!t)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  // 2. Created and assigned to someone.
  for (const task of created) {
    if (!task.assigneeId || isOwnRejectedTask(task)) continue;
    add(task.id, {
      id: `assigned-${task.id}`,
      task: taskView(task),
      forwardedAt: task.createdAt,
      toUser: task.assignee,
    });
  }

  // 3. Created by the user and forwarded by someone else (e.g. the assignee).
  for (const task of created) {
    const latest = latestNodeByTask.get(task.id);
    if (!latest || isOwnRejectedTask(task)) continue;
    const latestTo = userById.get(latest.toUserId);
    add(task.id, {
      id: `forwarded-by-other-${task.id}`,
      task: taskView(task),
      forwardedAt: latest.forwardedAt || task.updatedAt || task.createdAt,
      toUser: task.status === 'rejected' ? task.assignee || latestTo : latestTo || task.assignee,
      forwardedBy: userById.get(latest.fromUserId),
    });
  }

  // 4. Created by the user and in approval.
  for (const task of created) {
    if (task.status !== 'pending_approval') continue;
    add(task.id, {
      id: `pending-approval-${task.id}`,
      task: taskView(task),
      forwardedAt: task.updatedAt || task.createdAt,
      toUser: task.assignee || task.creator,
    });
  }

  // 5. User is a pending approver but it isn't their turn yet (or the task is still open).
  for (const row of myApproverRows) {
    const task = taskById.get(row.taskId);
    if (!task || approvalBucketTaskIds.has(task.id)) continue;
    if (!['open', 'in_progress', 'pending_approval'].includes(task.status)) continue;
    add(task.id, {
      id: `approver-${row.id}`,
      task: taskView(task),
      forwardedAt: task.updatedAt || task.createdAt,
      toUser: task.assignee || task.creator,
      approvalLevel: row.levelOrder,
    });
  }

  return Array.from(merged.values()).sort(
    (a, b) => new Date(b.forwardedAt).getTime() - new Date(a.forwardedAt).getTime(),
  );
}
