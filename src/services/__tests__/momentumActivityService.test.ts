/**
 * Activity report: positive/negative totals, v2 legacy exclusion, org attribution.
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

const mockGetConfig = jest.fn();
jest.mock('../momentumConfigService', () => ({
  getMomentumConfig: (...args: unknown[]) => mockGetConfig(...args),
}));

import { buildMomentumActivityReport } from '../momentumActivityService';

const baseConfig = {
  enabled: false,
  engineVersion: 'legacy' as const,
  timezone: 'Asia/Kolkata',
  approvalSlaHours: 48,
  earlyThresholdHours: 24,
  dailyFloorEnabled: false,
  teamVisibilityEnabled: true,
  slaAwardsEnabled: false,
  points: {},
};

describe('momentumActivityService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetConfig.mockResolvedValue({ ...baseConfig });
    mockTaskCount.mockResolvedValue(2);
    mockCommentCount.mockResolvedValue(3);
    mockApproverCount.mockResolvedValue(1);
    mockUserFindUnique.mockResolvedValue({
      id: 'u1',
      name: 'Ada',
      organizationId: 'org-1',
    });
    mockUserFindMany.mockResolvedValue([{ id: 'u1' }, { id: 'u2' }]);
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
        organizationId: 'org-1',
      },
      {
        id: 's2',
        userId: 'u1',
        signalType: 'completed_late',
        weight: -2,
        createdAt: new Date('2026-10-28T11:00:00Z'),
        sourceType: 'task',
        sourceId: 't1',
        organizationId: 'org-1',
      },
      {
        id: 's3',
        userId: 'u1',
        signalType: 'task_overdue',
        weight: -3,
        createdAt: new Date('2026-10-27T09:00:00Z'),
        sourceType: 'task',
        sourceId: 't2',
        organizationId: null,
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
    expect(report.activities.find((a) => a.key === 'completed')?.scoredCount).toBe(1);
    expect(report.footnotes.some((f) => f.includes('legacy'))).toBe(true);
  });

  test('v2 excludes resubmit/forward from net while still listing them', async () => {
    mockGetConfig.mockResolvedValue({
      ...baseConfig,
      enabled: true,
      engineVersion: 'v2',
    });
    mockSignalFindMany.mockResolvedValue([
      {
        id: 's1',
        userId: 'u1',
        signalType: 'comment_added',
        weight: 1,
        createdAt: new Date('2026-10-28T10:00:00Z'),
        sourceType: 'comment',
        sourceId: 'c1',
        organizationId: 'org-1',
      },
      {
        id: 's2',
        userId: 'u1',
        signalType: 'task_resubmitted',
        weight: 1,
        createdAt: new Date('2026-10-28T11:00:00Z'),
        sourceType: 'task',
        sourceId: 't1',
        organizationId: 'org-1',
      },
      {
        id: 's3',
        userId: 'u1',
        signalType: 'task_completed',
        weight: 5,
        createdAt: new Date('2026-10-28T12:00:00Z'),
        sourceType: 'task',
        sourceId: 't1',
        organizationId: 'org-1',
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

    expect(report.scoringActive).toBe(true);
    expect(report.totals.eventCount).toBe(3);
    expect(report.totals.scoredEventCount).toBe(2);
    expect(report.totals.points).toBe(6); // 1 + 5, resubmit excluded
    expect(report.bySignalType.find((r) => r.signalType === 'task_resubmitted')?.legacyExcluded).toBe(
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

  test('person and org queries both include null-org legacy via org members', async () => {
    mockSignalFindMany.mockResolvedValue([]);
    await buildMomentumActivityReport({
      requesterUserId: 'u1',
      organizationId: 'org-1',
      scope: 'me',
      from: '2026-10-01',
      to: '2026-10-31',
      isAdmin: false,
    });
    const meWhere = mockSignalFindMany.mock.calls[0][0].where;
    expect(meWhere.OR).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ organizationId: 'org-1', userId: 'u1' }),
        expect.objectContaining({ organizationId: null, userId: 'u1' }),
      ])
    );

    mockSignalFindMany.mockClear();
    mockSignalFindMany.mockResolvedValue([]);
    await buildMomentumActivityReport({
      requesterUserId: 'admin',
      organizationId: 'org-1',
      scope: 'org',
      from: '2026-10-01',
      to: '2026-10-31',
      isAdmin: true,
    });
    const orgWhere = mockSignalFindMany.mock.calls[0][0].where;
    expect(orgWhere.OR).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ organizationId: 'org-1' }),
        expect.objectContaining({ organizationId: null }),
      ])
    );
  });
});
