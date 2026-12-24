import { Response } from 'express';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';
import { buildTaskOrganizationFilter, buildTaskOrganizationFilterV2 } from '../utils/organizationFilter';
import { isV2 } from '../utils/featureFlags';
import {
  buildCacheKey,
  fingerprintQuery,
  invalidateRemindersCachesForOrg,
  moduleReadCache,
  TAB_NS,
} from '../information/cache/tabCache';

type ReminderStatusFilter = 'pending' | 'acknowledged' | 'all';
type ReminderScopeFilter = 'me' | 'all';

const isPrivilegedForAllScope = (req: AuthRequest): boolean => {
  return !!(req.user?.isSuperAdmin || req.user?.role === 'admin' || req.user?.role === 'department_head');
};

export const listReminderInstances = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const status = (String(req.query.status || 'pending').toLowerCase() as ReminderStatusFilter);
    const assigneeScope = (String(req.query.assigneeScope || 'me').toLowerCase() as ReminderScopeFilter);
    const taskId = req.query.taskId ? String(req.query.taskId) : undefined;
    const from = req.query.from ? new Date(String(req.query.from)) : undefined;
    const to = req.query.to ? new Date(String(req.query.to)) : undefined;
    const page = Math.max(1, Number(req.query.page || 1));
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize || 25)));
    const sortByRaw = String(req.query.sortBy || 'sentAt');
    const sortDir = String(req.query.sortDir || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
    const sortBy = (sortByRaw === 'acknowledgedAt' ? 'acknowledgedAt' : sortByRaw === 'dueDate' ? 'dueDate' : 'sentAt');

    if (!['pending', 'acknowledged', 'all'].includes(status)) {
      res.status(400).json({ error: 'Invalid status. Use pending|acknowledged|all' });
      return;
    }
    if (!['me', 'all'].includes(assigneeScope)) {
      res.status(400).json({ error: 'Invalid assigneeScope. Use me|all' });
      return;
    }
    if (assigneeScope === 'all' && !isPrivilegedForAllScope(req)) {
      res.status(403).json({ error: 'Insufficient permissions for assigneeScope=all' });
      return;
    }
    if (from && Number.isNaN(from.getTime())) {
      res.status(400).json({ error: 'Invalid from date' });
      return;
    }
    if (to && Number.isNaN(to.getTime())) {
      res.status(400).json({ error: 'Invalid to date' });
      return;
    }

    const orgId = req.user!.organizationId;
    const listKey = buildCacheKey(
      TAB_NS.remindersList,
      orgId,
      userId,
      fingerprintQuery([
        status,
        assigneeScope,
        taskId,
        from?.toISOString(),
        to?.toISOString(),
        page,
        pageSize,
        sortBy,
        sortDir,
      ]),
    );

    const payload = await moduleReadCache.getOrLoad(
      listKey,
      async () => {
        const taskOrgFilter = isV2('task')
          ? buildTaskOrganizationFilterV2(req)
          : await buildTaskOrganizationFilter(req);

        const scalarWhere: any = {
          ...(assigneeScope === 'me' ? { sentToUserId: userId } : {}),
          ...(taskId ? { taskId } : {}),
          ...(from || to
            ? {
                sentAt: {
                  ...(from ? { gte: from } : {}),
                  ...(to ? { lte: to } : {}),
                },
              }
            : {}),
        };

        // Org scope resolved to task ids up front: a `task: {...}` filter makes Prisma
        // $lookup every reminder row against the tasks collection.
        const candidateRows = await (prisma as any).reminderInstance.findMany({
          where: scalarWhere,
          select: { taskId: true },
          distinct: ['taskId'],
        });
        const candidateIds: string[] = candidateRows.map((r: any) => r.taskId);
        const allowedTaskIds: string[] = candidateIds.length
          ? (
              await prisma.task.findMany({
                where: { AND: [taskOrgFilter as any, { id: { in: candidateIds } }] },
                select: { id: true },
              })
            ).map((t) => t.id)
          : [];

        const where: any = {
          ...scalarWhere,
          ...(status !== 'all' ? { status } : {}),
          taskId: { in: allowedTaskIds },
        };

        const orderBy: any =
          sortBy === 'dueDate'
            ? { task: { dueDate: sortDir } }
            : { [sortBy]: sortDir };

        const [totalItems, rows, pendingCount, acknowledgedCount] = await Promise.all([
          (prisma as any).reminderInstance.count({ where }),
          (prisma as any).reminderInstance.findMany({
            where,
            include: {
              sentToUser: { select: { id: true, name: true, email: true } },
              acknowledgedBy: { select: { id: true, name: true, email: true } },
              task: {
                select: {
                  id: true,
                  title: true,
                  status: true,
                  dueDate: true,
                  creator: { select: { id: true, name: true, email: true } },
                  department: { select: { id: true, name: true } },
                  project: { select: { id: true, name: true } },
                },
              },
            },
            orderBy,
            skip: (page - 1) * pageSize,
            take: pageSize,
          }),
          (prisma as any).reminderInstance.count({
            where: {
              ...where,
              status: 'pending',
            },
          }),
          (prisma as any).reminderInstance.count({
            where: {
              ...where,
              status: 'acknowledged',
            },
          }),
        ]);

        const items = rows.map((ri: any) => ({
          id: ri.id,
          taskId: ri.taskId,
          taskTitle: ri.task?.title || 'Untitled task',
          taskStatus: ri.task?.status || null,
          departmentName: ri.task?.department?.name || null,
          projectName: ri.task?.project?.name || null,
          dueDate: ri.task?.dueDate || null,
          sentAt: ri.sentAt,
          reminderNumber: ri.reminderNumber,
          status: ri.status,
          sentToUser: ri.sentToUser || null,
          acknowledgedAt: ri.acknowledgedAt || null,
          acknowledgedBy: ri.acknowledgedBy || null,
          acknowledgmentComment: ri.acknowledgmentComment || null,
          commentId: ri.commentId || null,
          taskCreator: ri.task?.creator || null,
        }));

        return {
          items,
          pagination: {
            page,
            pageSize,
            totalItems,
            totalPages: Math.max(1, Math.ceil(totalItems / pageSize)),
          },
          summary: {
            pendingCount,
            acknowledgedCount,
          },
        };
      },
      { route: 'reminders-list', orgId },
    );

    res.json(payload);
  } catch (error: any) {
    console.error('List reminder instances error:', error);
    res.status(500).json({ error: 'Failed to fetch reminder instances', details: error?.message });
  }
};

export const acknowledgeReminderInstance = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { instanceId } = req.params;
    const { comment } = req.body;
    const userId = req.user!.userId;

    const commentTrimmed = typeof comment === 'string' ? comment.trim() : '';
    if (!commentTrimmed) {
      res.status(400).json({ error: 'Comment is required for reminder acknowledgment' });
      return;
    }

    const instance = await (prisma as any).reminderInstance.findUnique({
      where: { id: instanceId },
      include: {
        task: {
          include: {
            assignee: { select: { id: true, name: true } },
          },
        },
      },
    });

    if (!instance) {
      res.status(404).json({ error: 'Reminder instance not found' });
      return;
    }
    if (instance.status !== 'pending') {
      res.status(400).json({ error: 'Reminder instance already acknowledged' });
      return;
    }
    if (instance.sentToUserId !== userId && !isPrivilegedForAllScope(req)) {
      res.status(403).json({ error: 'Only the assignee can acknowledge this reminder instance' });
      return;
    }

    const task = instance.task;
    if (!task) {
      res.status(404).json({ error: 'Linked task not found' });
      return;
    }

    const now = new Date();

    const taskComment = await prisma.comment.create({
      data: {
        taskId: task.id,
        userId,
        content: `[Reminder #${instance.reminderNumber} Acknowledged] ${commentTrimmed}`,
      },
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
    });

    await prisma.reminderAcknowledgment.create({
      data: {
        taskId: task.id,
        userId,
        reminderSentAt: instance.sentAt || now,
        acknowledgedAt: now,
        comment: commentTrimmed,
      },
    });

    await (prisma as any).reminderInstance.update({
      where: { id: instanceId },
      data: {
        status: 'acknowledged',
        acknowledgedAt: now,
        acknowledgedById: userId,
        acknowledgmentComment: commentTrimmed,
        commentId: taskComment.id,
      },
    });

    await prisma.task.update({
      where: { id: task.id },
      data: { reminderAcknowledgedAt: now },
    });

    await prisma.taskActivity.create({
      data: {
        taskId: task.id,
        userId,
        action: 'reminder_acknowledged',
        description: `Reminder #${instance.reminderNumber} acknowledged: ${commentTrimmed}`,
        fieldName: 'reminder',
        oldValue: 'pending',
        newValue: 'acknowledged',
      },
    });

    try {
      if (task.creatorId && task.creatorId !== userId) {
        const io = req.app.get('io');
        const { createNotification } = await import('../services/notificationService');
        await createNotification(
          {
            userId: task.creatorId,
            type: 'reminder_acknowledged',
            title: 'Reminder Acknowledged',
            message: `${task.assignee?.name || 'Assignee'} acknowledged reminder #${instance.reminderNumber} for "${task.title}": ${commentTrimmed}`,
            link: `/tasks/${task.id}`,
            metadata: {
              taskId: task.id,
              acknowledgedBy: userId,
              reminderNumber: instance.reminderNumber,
              reminderInstanceId: instanceId,
            },
          },
          io
        );
      }
    } catch (notifError) {
      console.error('[Reminder Inbox] Failed to notify creator:', notifError);
    }

    invalidateRemindersCachesForOrg(req.user?.organizationId);
    res.json({
      success: true,
      message: 'Reminder instance acknowledged successfully',
      comment: taskComment,
      instance: {
        id: instanceId,
        status: 'acknowledged',
        acknowledgedAt: now,
        acknowledgedById: userId,
        commentId: taskComment.id,
      },
    });
  } catch (error: any) {
    console.error('Acknowledge reminder instance error:', error);
    res.status(500).json({ error: 'Failed to acknowledge reminder instance', details: error?.message });
  }
};

