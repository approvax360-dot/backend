import { OVERDUE_EXEMPT_STATUSES, buildActiveNotOverdueExemptWhere } from '../information/utils/overdueStatus';

describe('overdueStatus', () => {
  test('exempt set covers workflow-held and finished statuses', () => {
    expect(OVERDUE_EXEMPT_STATUSES).toEqual(
      expect.arrayContaining([
        'completed',
        'approved',
        'pending_approval',
        'pending_review',
        'on_hold',
        'cancelled',
      ]),
    );
  });

  test('builds a Prisma notIn fragment using the exempt set', () => {
    expect(buildActiveNotOverdueExemptWhere()).toEqual({
      status: { notIn: OVERDUE_EXEMPT_STATUSES },
    });
  });
});
