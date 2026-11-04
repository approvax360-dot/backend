/**
 * Award claim foundation tests with a mocked Prisma client.
 * Verifies zero-weight skip, missing org skip, and recoverable pending → completed path.
 */

const mockFindUnique = jest.fn();
const mockFindFirst = jest.fn();
const mockCreateClaim = jest.fn();
const mockUpdateClaim = jest.fn();
const mockCreateSignal = jest.fn();
const mockTransaction = jest.fn();
const mockFindManyClaims = jest.fn();

jest.mock('../../database', () => ({
  __esModule: true,
  default: {
    momentumAwardClaim: {
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
      findFirst: (...args: unknown[]) => mockFindFirst(...args),
      findMany: (...args: unknown[]) => mockFindManyClaims(...args),
      create: (...args: unknown[]) => mockCreateClaim(...args),
      update: (...args: unknown[]) => mockUpdateClaim(...args),
    },
    momentumSignal: {
      create: (...args: unknown[]) => mockCreateSignal(...args),
      findFirst: (...args: unknown[]) => mockFindFirst(...args),
    },
    $transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}));

import {
  AWARD_STATUS,
  awardMomentumSignal,
  reconcilePendingAwardClaims,
} from '../momentumAwardService';

const baseInput = {
  organizationId: 'org-1',
  userId: 'user-1',
  signalType: 'task_completed',
  dedupeKey: 'completed:task-1:1',
  weight: 5,
  sourceType: 'task',
  sourceId: 'task-1',
};

describe('momentumAwardService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('skips zero-weight awards without writing', async () => {
    const result = await awardMomentumSignal({ ...baseInput, weight: 0 });
    expect(result).toEqual({ status: 'skipped_zero_weight' });
    expect(mockCreateClaim).not.toHaveBeenCalled();
    expect(mockCreateSignal).not.toHaveBeenCalled();
  });

  test('skips missing organization', async () => {
    const result = await awardMomentumSignal({ ...baseInput, organizationId: '' });
    expect(result).toEqual({ status: 'skipped_missing_org' });
  });

  test('returns already_awarded when a completed claim exists', async () => {
    mockFindUnique.mockResolvedValue({
      id: 'claim-1',
      status: AWARD_STATUS.COMPLETED,
      signalId: 'sig-1',
    });

    const result = await awardMomentumSignal(baseInput);
    expect(result).toEqual({
      status: 'already_awarded',
      claimId: 'claim-1',
      signalId: 'sig-1',
    });
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  test('completes a pending claim by creating the missing signal', async () => {
    mockFindUnique.mockResolvedValue({
      id: 'claim-pending',
      status: AWARD_STATUS.PENDING_SIGNAL,
      signalId: null,
      payload: JSON.stringify({
        userId: 'user-1',
        signalType: 'task_completed',
        weight: 5,
        dedupeKey: 'completed:task-1:1',
        organizationId: 'org-1',
      }),
    });
    mockFindFirst.mockResolvedValue(null);
    mockCreateSignal.mockResolvedValue({ id: 'sig-new' });
    mockUpdateClaim.mockResolvedValue({});

    const result = await awardMomentumSignal(baseInput);
    expect(result.status).toBe('awarded');
    if (result.status === 'awarded') {
      expect(result.signalId).toBe('sig-new');
      expect(result.claimId).toBe('claim-pending');
    }
    expect(mockCreateSignal).toHaveBeenCalled();
    expect(mockUpdateClaim).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'claim-pending' },
        data: expect.objectContaining({
          status: AWARD_STATUS.COMPLETED,
          signalId: 'sig-new',
        }),
      })
    );
  });

  test('transaction success awards claim + signal', async () => {
    mockFindUnique.mockResolvedValue(null);
    mockTransaction.mockImplementation(async (fn: any) =>
      fn({
        momentumAwardClaim: {
          create: jest.fn().mockResolvedValue({ id: 'claim-tx' }),
          update: jest.fn().mockResolvedValue({ id: 'claim-tx' }),
        },
        momentumSignal: {
          create: jest.fn().mockResolvedValue({ id: 'sig-tx' }),
        },
      })
    );

    const result = await awardMomentumSignal(baseInput);
    expect(result).toEqual({
      status: 'awarded',
      claimId: 'claim-tx',
      signalId: 'sig-tx',
    });
  });

  test('reconcilePendingAwardClaims completes recoverable rows', async () => {
    mockFindManyClaims.mockResolvedValue([
      {
        id: 'claim-a',
        payload: JSON.stringify({
          userId: 'user-1',
          signalType: 'task_completed',
          weight: 5,
          dedupeKey: 'completed:task-9:1',
          organizationId: 'org-1',
        }),
      },
    ]);
    mockFindFirst.mockResolvedValue(null);
    mockCreateSignal.mockResolvedValue({ id: 'sig-r' });
    mockUpdateClaim.mockResolvedValue({});

    const summary = await reconcilePendingAwardClaims({ olderThanMs: 0, limit: 10 });
    expect(summary).toEqual({ scanned: 1, completed: 1, failed: 0 });
  });
});
