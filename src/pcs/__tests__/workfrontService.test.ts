import { createProgressEvent } from '../services/progressEventService';
import { getWorkfront } from '../services/workfrontService';

const mockProjectFindFirst = jest.fn();
const mockWorkfrontFindFirst = jest.fn();
const mockWorkItemFindFirst = jest.fn();
const mockInstanceFindFirst = jest.fn();
const mockAssignmentFindFirst = jest.fn();
const mockTransaction = jest.fn();

jest.mock('../../database', () => ({
  __esModule: true,
  default: {
    project: { findFirst: (...args: unknown[]) => mockProjectFindFirst(...args) },
    pcsWorkfront: {
      findFirst: (...args: unknown[]) => mockWorkfrontFindFirst(...args),
    },
    pcsWorkItem: {
      findFirst: (...args: unknown[]) => mockWorkItemFindFirst(...args),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    pcsWorkPackageInstance: {
      findFirst: (...args: unknown[]) => mockInstanceFindFirst(...args),
    },
    pcsWorkfrontAssignment: {
      findFirst: (...args: unknown[]) => mockAssignmentFindFirst(...args),
    },
    pcsProgressEvent: {
      create: jest.fn(),
    },
    $transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}));

describe('progressEventService', () => {
  const orgA = 'org-a';
  const projectId = 'proj-1';
  const workfrontId = 'wf-1';
  const workItemId = 'wi-1';
  const instanceId = 'inst-1';
  const userId = 'user-1';

  beforeEach(() => {
    jest.clearAllMocks();
    mockProjectFindFirst.mockResolvedValue({
      id: projectId,
      organizationId: orgA,
      pcsEnabled: true,
    });
    mockWorkfrontFindFirst.mockResolvedValue({
      id: workfrontId,
      organizationId: orgA,
      projectId,
      code: 'F12-SITE',
      name: 'Floor 12 Site',
      assignments: [],
    });
    mockWorkItemFindFirst.mockResolvedValue({
      id: workItemId,
      organizationId: orgA,
      projectId,
      workPackageInstanceId: instanceId,
    });
    mockInstanceFindFirst.mockResolvedValue({
      id: instanceId,
      organizationId: orgA,
      projectId,
    });
    mockAssignmentFindFirst.mockResolvedValue({
      id: 'assign-1',
      workfrontId,
      assignableType: 'work_item',
      assignableId: workItemId,
      status: 'active',
    });
  });

  it('rolls up percentComplete to Work Item on create', async () => {
    const mockEventCreate = jest.fn().mockResolvedValue({
      id: 'evt-1',
      percentComplete: 75,
    });
    const mockItemUpdate = jest.fn().mockResolvedValue({});
    const mockItemFindUnique = jest.fn().mockResolvedValue({
      id: workItemId,
      actualStart: null,
    });

    mockTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        pcsProgressEvent: { create: mockEventCreate },
        pcsWorkItem: {
          findUnique: mockItemFindUnique,
          update: mockItemUpdate,
        },
      };
      return fn(tx);
    });

    await createProgressEvent({
      organizationId: orgA,
      projectId,
      workfrontId,
      workItemId,
      reportedById: userId,
      eventDate: new Date('2026-03-01'),
      percentComplete: 75,
    });

    expect(mockItemUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: workItemId },
        data: expect.objectContaining({
          percentComplete: 75,
          actualStart: expect.any(Date),
        }),
      })
    );
  });

  it('rejects progress when work scope not assigned to Workfront', async () => {
    mockAssignmentFindFirst.mockResolvedValue(null);

    await expect(
      createProgressEvent({
        organizationId: orgA,
        projectId,
        workfrontId,
        workItemId,
        reportedById: userId,
        eventDate: new Date('2026-03-01'),
        percentComplete: 50,
      })
    ).rejects.toMatchObject({
      message: expect.stringMatching(/not assigned/i),
    });
  });
});

describe('workfront tenant isolation', () => {
  it('org A cannot read org B Workfront', async () => {
    mockWorkfrontFindFirst.mockResolvedValue(null);

    await expect(getWorkfront('wf-1', 'org-a')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    expect(mockWorkfrontFindFirst).toHaveBeenCalledWith({
      where: { id: 'wf-1', organizationId: 'org-a' },
      include: expect.any(Object),
    });
  });
});
