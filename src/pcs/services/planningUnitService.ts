import prisma from '../../database';
import { PlanningUnitTreeNode } from '../types';
import { assertPcsProjectAccess, PcsTenantError, pcsOrgFilter } from '../utils/pcsTenant';
import { getPlanningUnitType } from './planningUnitTypeService';

export interface CreatePlanningUnitInput {
  organizationId: string;
  projectId: string;
  planningUnitTypeId: string;
  code: string;
  name: string;
  parentNodeId?: string | null;
  sortOrder?: number;
  status?: string;
  metadata?: string;
  externalRef?: string;
  tags?: string[];
}

export interface UpdatePlanningUnitInput {
  name?: string;
  code?: string;
  parentNodeId?: string | null;
  sortOrder?: number;
  status?: string;
  metadata?: string | null;
  externalRef?: string | null;
  tags?: string[];
  planningUnitTypeId?: string;
}

function buildTree(flat: Omit<PlanningUnitTreeNode, 'children'>[]): PlanningUnitTreeNode[] {
  const byId = new Map<string, PlanningUnitTreeNode>();
  const roots: PlanningUnitTreeNode[] = [];

  for (const node of flat) {
    byId.set(node.id, { ...node, children: [] });
  }

  for (const node of byId.values()) {
    if (node.parentNodeId && byId.has(node.parentNodeId)) {
      byId.get(node.parentNodeId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const sortNodes = (nodes: PlanningUnitTreeNode[]) => {
    nodes.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
    nodes.forEach((n) => sortNodes(n.children));
  };
  sortNodes(roots);
  return roots;
}

export async function getPlanningUnitTree(
  projectId: string,
  organizationId: string
): Promise<PlanningUnitTreeNode[]> {
  await assertPcsProjectAccess(projectId, organizationId, { requirePcsEnabled: true });

  const nodes = await prisma.pcsControlNode.findMany({
    where: { projectId, ...pcsOrgFilter(organizationId) },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
  });

  return buildTree(nodes);
}

export async function getPlanningUnit(id: string, organizationId: string) {
  const node = await prisma.pcsControlNode.findFirst({
    where: { id, ...pcsOrgFilter(organizationId) },
    include: { planningUnitType: true },
  });
  if (!node) {
    throw new PcsTenantError('Planning Unit not found', 'NOT_FOUND');
  }
  return node;
}

async function validateParent(
  projectId: string,
  organizationId: string,
  parentNodeId: string | null | undefined,
  selfId?: string
) {
  if (!parentNodeId) return;
  if (selfId && parentNodeId === selfId) {
    throw new PcsTenantError('Planning Unit cannot be its own parent', 'FORBIDDEN');
  }
  const parent = await prisma.pcsControlNode.findFirst({
    where: { id: parentNodeId, projectId, ...pcsOrgFilter(organizationId) },
  });
  if (!parent) {
    throw new PcsTenantError('Parent Planning Unit not found in this project', 'NOT_FOUND');
  }
}

export async function createPlanningUnit(input: CreatePlanningUnitInput) {
  await assertPcsProjectAccess(input.projectId, input.organizationId, { requirePcsEnabled: true });
  await getPlanningUnitType(input.planningUnitTypeId, input.organizationId);
  await validateParent(input.projectId, input.organizationId, input.parentNodeId);

  const code = input.code.trim();
  const name = input.name.trim();
  if (!code || !name) {
    throw new PcsTenantError('Code and name are required', 'FORBIDDEN');
  }

  const duplicate = await prisma.pcsControlNode.findFirst({
    where: { projectId: input.projectId, code },
  });
  if (duplicate) {
    throw new PcsTenantError(`Planning Unit code "${code}" already exists in project`, 'FORBIDDEN');
  }

  return prisma.pcsControlNode.create({
    data: {
      organizationId: input.organizationId,
      projectId: input.projectId,
      planningUnitTypeId: input.planningUnitTypeId,
      parentNodeId: input.parentNodeId ?? null,
      code,
      name,
      sortOrder: input.sortOrder ?? 0,
      status: input.status ?? 'planned',
      metadata: input.metadata ?? null,
      externalRef: input.externalRef ?? null,
      tags: input.tags ?? [],
    },
    include: { planningUnitType: true },
  });
}

export async function updatePlanningUnit(
  id: string,
  organizationId: string,
  input: UpdatePlanningUnitInput
) {
  const existing = await getPlanningUnit(id, organizationId);

  if (input.planningUnitTypeId) {
    await getPlanningUnitType(input.planningUnitTypeId, organizationId);
  }

  if (input.parentNodeId !== undefined) {
    await validateParent(existing.projectId, organizationId, input.parentNodeId, id);
    // Prevent cycles: parent cannot be a descendant
    if (input.parentNodeId) {
      const descendants = await collectDescendantIds(id, organizationId);
      if (descendants.has(input.parentNodeId)) {
        throw new PcsTenantError('Cannot move Planning Unit under its own descendant', 'FORBIDDEN');
      }
    }
  }

  if (input.code && input.code !== existing.code) {
    const dup = await prisma.pcsControlNode.findFirst({
      where: { projectId: existing.projectId, code: input.code.trim(), NOT: { id } },
    });
    if (dup) {
      throw new PcsTenantError(`Planning Unit code "${input.code}" already exists`, 'FORBIDDEN');
    }
  }

  return prisma.pcsControlNode.update({
    where: { id },
    data: {
      ...(input.name !== undefined && { name: input.name.trim() }),
      ...(input.code !== undefined && { code: input.code.trim() }),
      ...(input.parentNodeId !== undefined && { parentNodeId: input.parentNodeId }),
      ...(input.sortOrder !== undefined && { sortOrder: input.sortOrder }),
      ...(input.status !== undefined && { status: input.status }),
      ...(input.metadata !== undefined && { metadata: input.metadata }),
      ...(input.externalRef !== undefined && { externalRef: input.externalRef }),
      ...(input.tags !== undefined && { tags: input.tags }),
      ...(input.planningUnitTypeId !== undefined && {
        planningUnitTypeId: input.planningUnitTypeId,
      }),
    },
    include: { planningUnitType: true },
  });
}

async function collectDescendantIds(rootId: string, organizationId: string): Promise<Set<string>> {
  const all = await prisma.pcsControlNode.findMany({
    where: pcsOrgFilter(organizationId),
    select: { id: true, parentNodeId: true },
  });
  const childrenByParent = new Map<string, string[]>();
  for (const n of all) {
    if (n.parentNodeId) {
      const list = childrenByParent.get(n.parentNodeId) ?? [];
      list.push(n.id);
      childrenByParent.set(n.parentNodeId, list);
    }
  }
  const result = new Set<string>();
  const stack = [...(childrenByParent.get(rootId) ?? [])];
  while (stack.length) {
    const id = stack.pop()!;
    if (result.has(id)) continue;
    result.add(id);
    stack.push(...(childrenByParent.get(id) ?? []));
  }
  return result;
}

export async function deletePlanningUnit(id: string, organizationId: string) {
  const node = await getPlanningUnit(id, organizationId);

  const childCount = await prisma.pcsControlNode.count({
    where: { parentNodeId: id, organizationId },
  });
  if (childCount > 0) {
    throw new PcsTenantError('Remove or reassign child Planning Units first', 'FORBIDDEN');
  }

  const packageCount = await prisma.pcsWorkPackageInstance.count({
    where: { controlNodeId: id, organizationId },
  });
  if (packageCount > 0) {
    throw new PcsTenantError('Planning Unit has Work Package instances attached', 'FORBIDDEN');
  }

  await prisma.pcsControlNode.delete({ where: { id: node.id } });
}

export async function reorderPlanningUnits(
  projectId: string,
  organizationId: string,
  items: Array<{ id: string; sortOrder: number; parentNodeId?: string | null }>
) {
  await assertPcsProjectAccess(projectId, organizationId, { requirePcsEnabled: true });

  for (const item of items) {
    const node = await prisma.pcsControlNode.findFirst({
      where: { id: item.id, projectId, ...pcsOrgFilter(organizationId) },
    });
    if (!node) {
      throw new PcsTenantError(`Planning Unit ${item.id} not found in project`, 'NOT_FOUND');
    }
    if (item.parentNodeId !== undefined) {
      await validateParent(projectId, organizationId, item.parentNodeId, item.id);
    }
  }

  await prisma.$transaction(
    items.map((item) =>
      prisma.pcsControlNode.update({
        where: { id: item.id },
        data: {
          sortOrder: item.sortOrder,
          ...(item.parentNodeId !== undefined && { parentNodeId: item.parentNodeId }),
        },
      })
    )
  );

  return getPlanningUnitTree(projectId, organizationId);
}
