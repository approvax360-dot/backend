import prisma from '../../../database';
import { AuthRequest } from '../../../middleware/auth';
import { utcDayBounds, utcMonthStart } from '../../utils/dueDateAttention';
import {
  buildWorkspaceScopeWhere,
  buildWorkspaceScopeWhereWithStatus,
} from '../../utils/workspaceScopeQuery';
import { buildActiveNotOverdueExemptWhere } from '../../utils/overdueStatus';
import { WorkspaceFocusDto } from '../../dtos/workspaceFocus.dto';

function andWhere(
  base: Record<string, unknown>,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  return { AND: [base, extra] };
}

export async function countWorkspaceFocus(req: AuthRequest): Promise<WorkspaceFocusDto> {
  const base = await buildWorkspaceScopeWhere(req);
  const { todayStart, todayEnd } = utcDayBounds();
  const monthStart = utcMonthStart();

  const activeNotCompleted = { status: { notIn: ['completed', 'approved'] } };
  // Workflow-held statuses (e.g. pending_approval) must never count as "overdue"
  // by date alone — keep this identical to the list-view showOverdueOnly filter
  // and the Overdue status badge logic so the card total always matches the table.
  const activeNotOverdueExempt = buildActiveNotOverdueExemptWhere();

  const completedBase = await buildWorkspaceScopeWhereWithStatus(req, 'completed');

  const [
    needsAttention,
    dueToday,
    overdue,
    inProgress,
    completedThisMonth,
  ] = await Promise.all([
    prisma.task.count({
      where: andWhere(base, {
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
            AND: [{ dueDate: { lt: todayStart } }, activeNotOverdueExempt],
          },
        ],
      }),
    }),
    prisma.task.count({
      where: andWhere(base, {
        dueDate: { gte: todayStart, lte: todayEnd },
        ...activeNotCompleted,
      }),
    }),
    prisma.task.count({
      where: andWhere(base, {
        OR: [
          { status: 'overdue' },
          {
            AND: [{ dueDate: { lt: todayStart } }, activeNotOverdueExempt],
          },
        ],
      }),
    }),
    prisma.task.count({
      where: andWhere(base, { status: 'in_progress' }),
    }),
    prisma.task.count({
      where: andWhere(completedBase, {
        updatedAt: { gte: monthStart },
      }),
    }),
  ]);

  return {
    needsAttention,
    dueToday,
    overdue,
    inProgress,
    completedThisMonth,
  };
}
