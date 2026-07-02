/**
 * Statuses where a past-due calendar date must NOT surface as "Overdue" —
 * work is already resolved or held in a workflow step, not neglected.
 * Mirrors Frontend/src/lib/taskOverdue.ts OVERDUE_EXEMPT_STATUSES.
 */
export const OVERDUE_EXEMPT_STATUSES = [
  'completed',
  'approved',
  'pending_approval',
  'pending_review',
  'on_hold',
  'cancelled',
];

/** Prisma where-fragment: status not in the overdue-exempt set. */
export function buildActiveNotOverdueExemptWhere(): Record<string, unknown> {
  return { status: { notIn: OVERDUE_EXEMPT_STATUSES } };
}
