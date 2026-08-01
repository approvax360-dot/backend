import { getPlanningUnit, getPlanningUnitTree } from '../services/planningUnitService';
import { getPlanningUnitType } from '../services/planningUnitTypeService';
import { PcsTenantError } from '../utils/pcsTenant';

const mockProjectFindFirst = jest.fn();
const mockTypeFindFirst = jest.fn();
const mockTypeFindMany = jest.fn();
const mockNodeFindMany = jest.fn();
const mockNodeFindFirst = jest.fn();

jest.mock('../../database', () => ({
  __esModule: true,
  default: {
    project: { findFirst: (...args: unknown[]) => mockProjectFindFirst(...args) },
    pcsPlanningUnitType: {
      findFirst: (...args: unknown[]) => mockTypeFindFirst(...args),
      findMany: (...args: unknown[]) => mockTypeFindMany(...args),
    },
    pcsControlNode: {
      findMany: (...args: unknown[]) => mockNodeFindMany(...args),
      findFirst: (...args: unknown[]) => mockNodeFindFirst(...args),
    },
  },
}));

describe('PCS tenant isolation', () => {
  const orgA = 'org-a-1111';
  const orgB = 'org-b-2222';
  const projectA = 'project-a';
  const typeA = 'type-a';
  const nodeA = 'node-a';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('Planning Unit type access', () => {
    it('org A cannot read org B Planning Unit type (404)', async () => {
      mockTypeFindFirst.mockResolvedValue(null);

      await expect(getPlanningUnitType(typeA, orgA)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });

      expect(mockTypeFindFirst).toHaveBeenCalledWith({
        where: { id: typeA, organizationId: orgA },
      });
    });

    it('returns type when organizationId matches', async () => {
      const row = {
        id: typeA,
        organizationId: orgA,
        code: 'tower',
        name: 'Tower',
        description: null,
        sortOrder: 0,
        metadata: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      mockTypeFindFirst.mockResolvedValue(row);

      const result = await getPlanningUnitType(typeA, orgA);
      expect(result.organizationId).toBe(orgA);
    });
  });

  describe('Planning Unit tree access', () => {
    it('org A cannot load tree for org B project', async () => {
      mockProjectFindFirst.mockResolvedValue(null);

      await expect(getPlanningUnitTree(projectA, orgA)).rejects.toThrow(PcsTenantError);
      expect(mockProjectFindFirst).toHaveBeenCalledWith({
        where: { id: projectA, organizationId: orgA },
        select: { id: true, organizationId: true, pcsEnabled: true },
      });
    });

    it('rejects when PCS not enabled on project', async () => {
      mockProjectFindFirst.mockResolvedValue({
        id: projectA,
        organizationId: orgA,
        pcsEnabled: false,
      });

      await expect(getPlanningUnitTree(projectA, orgA)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringMatching(/PCS is not enabled/i),
      });
    });

    it('scopes control nodes query to organizationId', async () => {
      mockProjectFindFirst.mockResolvedValue({
        id: projectA,
        organizationId: orgA,
        pcsEnabled: true,
      });
      mockNodeFindMany.mockResolvedValue([]);

      await getPlanningUnitTree(projectA, orgA);

      expect(mockNodeFindMany).toHaveBeenCalledWith({
        where: { projectId: projectA, organizationId: orgA },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      });
    });
  });

  describe('Planning Unit by id', () => {
    it('org B node invisible to org A tenant filter', async () => {
      mockNodeFindFirst.mockResolvedValue(null);

      await expect(getPlanningUnit(nodeA, orgA)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });

      expect(mockNodeFindFirst).toHaveBeenCalledWith({
        where: { id: nodeA, organizationId: orgA },
        include: { planningUnitType: true },
      });
    });

    it('does not leak org B node when queried with org B filter only', async () => {
      const orgBNode = {
        id: nodeA,
        organizationId: orgB,
        projectId: projectA,
        parentNodeId: null,
        planningUnitTypeId: typeA,
        code: 'F12',
        name: 'Floor 12',
        sortOrder: 0,
        status: 'planned',
        metadata: null,
        externalRef: null,
        tags: [],
        createdAt: new Date(),
        updatedAt: new Date(),
        planningUnitType: { id: typeA, name: 'Floor', code: 'floor' },
      };

      mockNodeFindFirst.mockImplementation(async (args: { where?: { organizationId?: string } }) => {
        if (args?.where?.organizationId === orgB) {
          return orgBNode;
        }
        return null;
      });

      await expect(getPlanningUnit(nodeA, orgA)).rejects.toMatchObject({ code: 'NOT_FOUND' });

      const found = await getPlanningUnit(nodeA, orgB);
      expect(found.organizationId).toBe(orgB);
    });
  });
});
