import {
  getWorkPackage,
  transitionWorkPackageInstance,
} from '../services/workPackageService';
import { deleteWorkItem } from '../services/workItemService';

const mockProjectFindFirst = jest.fn();
const mockPackageFindFirst = jest.fn();
const mockInstanceFindFirst = jest.fn();
const mockInstanceUpdate = jest.fn();
const mockProgressEventCount = jest.fn();
const mockItemFindFirst = jest.fn();
const mockItemDelete = jest.fn();
const mockEvaluateDependencies = jest.fn();

jest.mock('../services/dependencyEngine', () => ({
  evaluateDependencies: (...args: unknown[]) => mockEvaluateDependencies(...args),
}));

jest.mock('../../database', () => ({
  __esModule: true,
  default: {
    project: { findFirst: (...args: unknown[]) => mockProjectFindFirst(...args) },
    pcsWorkPackage: {
      findFirst: (...args: unknown[]) => mockPackageFindFirst(...args),
    },
    pcsWorkPackageInstance: {
      findFirst: (...args: unknown[]) => mockInstanceFindFirst(...args),
      update: (...args: unknown[]) => mockInstanceUpdate(...args),
    },
    pcsProgressEvent: {
      count: (...args: unknown[]) => mockProgressEventCount(...args),
    },
    pcsWorkItem: {
      findFirst: (...args: unknown[]) => mockItemFindFirst(...args),
      delete: (...args: unknown[]) => mockItemDelete(...args),
    },
  },
}));

describe('workPackageService', () => {
  const orgA = 'org-a';
  const orgB = 'org-b';
  const instanceId = 'inst-1';
  const projectId = 'proj-1';

  const baseInstance = {
    id: instanceId,
    organizationId: orgA,
    projectId,
    workPackageId: 'wp-lib-1',
    controlNodeId: null,
    instanceCode: 'RAFT-01',
    name: 'Raft Foundation',
    plannedStart: new Date('2026-02-01'),
    plannedFinish: new Date('2026-02-28'),
    actualStart: null,
    actualFinish: null,
    lifecycleStatus: 'draft',
    readinessState: 'not_evaluated',
    metadata: null,
    externalRef: null,
    tags: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    workPackage: { id: 'wp-lib-1', code: 'RAFT', name: 'Raft', category: null },
    controlNode: null,
    workItems: [] as Array<{ percentComplete: number | null; lifecycleStatus: string }>,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockProgressEventCount.mockResolvedValue(0);
    mockEvaluateDependencies.mockResolvedValue({
      blockedBy: [],
      warnings: [],
      criticalChain: [],
      ruleTypesNotConfigured: ['approval_gate', 'constraint_gate'],
      cyclesDetected: [],
    });
  });

  describe('tenant isolation', () => {
    it('org A cannot read org B Work Package library entry', async () => {
      mockPackageFindFirst.mockResolvedValue(null);

      await expect(getWorkPackage('wp-1', orgA)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });

      expect(mockPackageFindFirst).toHaveBeenCalledWith({
        where: { id: 'wp-1', organizationId: orgA },
        include: { category: true },
      });
    });
  });

  describe('lifecycle transition integration', () => {
    it('rejects draft → planned with zero Work Items (invariant P2)', async () => {
      mockInstanceFindFirst.mockResolvedValue({ ...baseInstance, workItems: [] });

      await expect(
        transitionWorkPackageInstance(instanceId, orgA, { toStatus: 'planned' })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringMatching(/Work Item/i),
      });

      expect(mockInstanceUpdate).not.toHaveBeenCalled();
    });

    it('allows draft → planned when items and dates exist', async () => {
      const withItems = {
        ...baseInstance,
        workItems: [{ percentComplete: 0, lifecycleStatus: 'draft' }],
      };
      mockInstanceFindFirst.mockResolvedValue(withItems);
      mockInstanceUpdate.mockResolvedValue({
        ...withItems,
        lifecycleStatus: 'planned',
        readinessState: 'ready',
      });

      const result = await transitionWorkPackageInstance(instanceId, orgA, {
        toStatus: 'planned',
      });

      expect(result.lifecycleStatus).toBe('planned');
      expect(mockInstanceUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: instanceId },
          data: expect.objectContaining({ lifecycleStatus: 'planned' }),
        })
      );
    });

    it('rejects ready → in_progress without start signal', async () => {
      mockInstanceFindFirst.mockResolvedValue({
        ...baseInstance,
        lifecycleStatus: 'ready',
        workItems: [{ percentComplete: 0, lifecycleStatus: 'draft' }],
      });

      await expect(
        transitionWorkPackageInstance(instanceId, orgA, { toStatus: 'in_progress' })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringMatching(/start/i),
      });
    });

    it('allows ready → in_progress with explicit start signal and sets actualStart', async () => {
      const readyInstance = {
        ...baseInstance,
        lifecycleStatus: 'ready',
        workItems: [{ percentComplete: 0, lifecycleStatus: 'draft' }],
      };
      mockInstanceFindFirst.mockResolvedValue(readyInstance);
      mockInstanceUpdate.mockImplementation(async (args: { data: Record<string, unknown> }) => ({
        ...readyInstance,
        ...args.data,
        actualStart: args.data.actualStart,
      }));

      const result = await transitionWorkPackageInstance(instanceId, orgA, {
        toStatus: 'in_progress',
        hasStartSignal: true,
      });

      expect(result.lifecycleStatus).toBe('in_progress');
      expect(mockInstanceUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            lifecycleStatus: 'in_progress',
            actualStart: expect.any(Date),
          }),
        })
      );
    });
  });
});

describe('workItemService delete guard', () => {
  const orgA = 'org-a';
  const instanceId = 'inst-1';
  const projectId = 'proj-1';
  const itemId = 'item-1';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('blocks deleting last Work Item from committed instance', async () => {
    mockItemFindFirst.mockResolvedValue({
      id: itemId,
      organizationId: orgA,
      projectId,
      workPackageInstanceId: instanceId,
      code: 'WI-1',
      name: 'Rebar',
    });
    mockInstanceFindFirst.mockResolvedValue({
      id: instanceId,
      organizationId: orgA,
      projectId,
      lifecycleStatus: 'planned',
      workItems: [{ id: itemId, percentComplete: 0, lifecycleStatus: 'draft' }],
      workPackage: { category: null },
      controlNode: null,
    });

    await expect(
      deleteWorkItem(itemId, orgA, instanceId, projectId)
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringMatching(/last Work Item/i),
    });

    expect(mockItemDelete).not.toHaveBeenCalled();
  });
});
