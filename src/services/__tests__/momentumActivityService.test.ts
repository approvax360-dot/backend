/**
 * Lightweight unit coverage for activity aggregation helpers via the public report
 * builder with a mocked Prisma client.
 */

const mockTaskCount = jest.fn();
const mockCommentCount = jest.fn();
const mockApproverCount = jest.fn();
const mockSignalFindMany = jest.fn();
const mockUserFindUnique = jest.fn();
const mockUserFindMany = jest.fn();

jest.mock('../../database', () => ({
  __esModule: true,
  default: {
    task: { count: (...args: unknown[]) => mockTaskCount(...args) },
    comment: { count: (...args: unknown[]) => mockCommentCount(...args) },
    taskApprover: { count: (...args: unknown[]) => mockApproverCount(...args) },
    momentumSignal: {
      findMany: (...args: unknown[]) => mockSignalFindMany(...args),
    },
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
      findMany: (...args: unknown[]) => mockUserFindMany(...args),
    },
  },
}));

jest.mock('../momentumConfigService', () => ({
  getMomentumConfig: jest.fn(async () => ({
    enabled: true,
    engineVersion: 'v2',
    timezone: 'Asia/Kolkata',
    approvalSlaHours: 48,
    earlyThresholdHours: 24,
    dailyFloorEnabled: false,
    teamVisibilityEnabled: true,
    slaAwardsEnabled: false,
    points: {},
  })),
}));

import { buildMomentumActivityReport } from '../momentumActivityService';

describe('momentumActivityService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTaskCount.mockResolvedValue(2);
    mockCommentCount.mockResolvedValue(3);
    mockApproverCount.mockResolvedValue(1);
    mockUserFindUnique.mockResolvedValue({
      id: 'u1',
      name: 'Ada',
      organizationId: 'org-1',
    });
  });

  test('sums positive and negative points separately for me scope', async () => {
    mockSignalFindMany.mockResolvedValue([
      {
        id: 's1',
        userId: 'u1',
        signalType: 'task_completed',
        weight: 5,
        createdAt: new Date('2026-10-28T10:00:00Z'),
        sourceType: 'task',
        sourceId: 't1',
      },
      {
        id: 's2',
        userId: 'u1',
        signalType: 'completed_late',
        weight: -2,
        createdAt: new Date('2026-10-28T11:00:00Z'),
        sourceType: 'task',
        sourceId: 't1',
      },
      {
        id: 's3',
        userId: 'u1',
        signalType: 'task_overdue',
        weight: -3,
        createdAt: new Date('2026-10-27T09:00:00Z'),
        sourceType: 'task',
        sourceId: 't2',
      },
    ]);

    const report = await buildMomentumActivityReport({
      requesterUserId: 'u1',
      organizationId: 'org-1',
      scope: 'me',
      from: '2026-10-01',
      to: '2026-10-31',
      isAdmin: false,
    });

    expect(report.totals.positivePoints).toBe(5);
    expect(report.totals.negativePoints).toBe(-5);
    expect(report.totals.points).toBe(0);
    expect(report.activities.find((a) => a.key === 'completed_late')?.points).toBe(-2);
    expect(report.activities.find((a) => a.key === 'overdue')?.points).toBe(-3);
    expect(report.bySignalType.some((r) => r.signalType === 'task_overdue' && r.points === -3)).toBe(
      true
    );
  });

  test('rejects non-admin org scope', async () => {
    await expect(
      buildMomentumActivityReport({
        requesterUserId: 'u1',
        organizationId: 'org-1',
        scope: 'org',
        isAdmin: false,
      })
    ).rejects.toMatchObject({ status: 403 });
  });
});
