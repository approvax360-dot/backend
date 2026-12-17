import { Response } from 'express';
import ExcelJS from 'exceljs';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';
import { buildOrganizationFilter, verifyOrganizationAccess } from '../utils/organizationFilter';
import { notifyTaskAssigned } from '../services/notificationService';
import { sheetToJson } from '../utils/excelUtils';
import { getSnagLevelNames, saveSnagLevelNames, snagTrade } from '../services/snagLevelNames';

const userBrief = { id: true, name: true, email: true } as const;

/**
 * Simple trackable task: creator owns it, assignee must act.
 * Used for denage assign + verify/approval handoff.
 */
async function createSnagAssignedTask(args: {
  title: string;
  description: string;
  creatorId: string;
  assigneeId: string;
  projectId: string;
  organizationId?: string | null;
  snagId: string;
}): Promise<{ id: string; assigneeId: string; creatorId: string }> {
  const task = await prisma.task.create({
    data: {
      title: args.title,
      description: `${args.description}\n\nOpen Snagger: /pcs/snag/items/${args.snagId}\nSnag ID: ${args.snagId}`,
      creatorId: args.creatorId,
      assigneeId: args.assigneeId,
      assigneeType: 'user',
      organizationId: args.organizationId ?? undefined,
      projectId: args.projectId,
      approvalType: 'none',
      status: 'open',
    },
  });

  try {
    await notifyTaskAssigned(args.assigneeId, task.id, task.title, args.creatorId);
  } catch (e) {
    console.warn('snag task notify failed', task.id, e);
  }

  return { id: task.id, assigneeId: args.assigneeId, creatorId: args.creatorId };
}

async function createDenageTask(args: {
  snagId: string;
  title: string;
  vendorName?: string | null;
  projectId: string;
  organizationId?: string | null;
  creatorId: string;
  denagerId: string;
  reason?: string;
}) {
  return createSnagAssignedTask({
    title: `Denage: ${args.title}`,
    description: `${args.reason || 'Snag assigned to you for denage.'}${
      args.vendorName ? `\nVendor: ${args.vendorName}` : ''
    }`,
    creatorId: args.creatorId,
    assigneeId: args.denagerId,
    projectId: args.projectId,
    organizationId: args.organizationId,
    snagId: args.snagId,
  });
}

async function createVerifyTask(args: {
  snagId: string;
  title: string;
  vendorName?: string | null;
  projectId: string;
  organizationId?: string | null;
  /** Snag creator — owns the task for tracking */
  creatorId: string;
  /** Approver / creator who must verify */
  assigneeId: string;
  remarks?: string | null;
}) {
  return createSnagAssignedTask({
    title: `Verify denage: ${args.title}`,
    description: `Denage submitted — please verify / approve.${
      args.vendorName ? `\nVendor: ${args.vendorName}` : ''
    }${args.remarks ? `\nRemarks: ${args.remarks}` : ''}`,
    creatorId: args.creatorId,
    assigneeId: args.assigneeId,
    projectId: args.projectId,
    organizationId: args.organizationId,
    snagId: args.snagId,
  });
}

function isAdmin(req: AuthRequest): boolean {
  return req.user?.role === 'admin' || !!req.user?.isSuperAdmin;
}

async function getMembership(projectId: string, userId: string) {
  return prisma.snagProjectMember.findUnique({
    where: { projectId_userId: { projectId, userId } },
  });
}

type ProjectAccessOk = {
  ok: true;
  project: {
    id: string;
    organizationId: string | null;
    name: string;
    color: string;
    isArchived: boolean;
  };
  membership: Awaited<ReturnType<typeof getMembership>>;
};

type ProjectAccessErr = { ok: false; error: string; status: number };

async function assertProjectAccess(
  req: AuthRequest,
  projectId: string
): Promise<ProjectAccessOk | ProjectAccessErr> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, organizationId: true, name: true, color: true, isArchived: true },
  });
  if (!project) return { ok: false, error: 'Project not found', status: 404 };
  const ok = await verifyOrganizationAccess(req, project.organizationId);
  if (!ok) return { ok: false, error: 'Access denied', status: 403 };

  if (isAdmin(req)) return { ok: true, project, membership: null };

  const membership = await getMembership(projectId, req.user!.userId);
  if (!membership?.enrolled) {
    return { ok: false, error: 'Not enrolled in this snag project', status: 403 };
  }
  return { ok: true, project, membership };
}

type UnitProgressRow = {
  locationId: string;
  level1Done: boolean;
  level2Done: boolean;
  level3Done: boolean;
  level3Skipped: boolean;
  customerReady: boolean;
  customerDone: boolean;
};

async function getOrCreateUnitProgress(projectId: string, locationId: string, organizationId?: string | null) {
  return prisma.snagUnitProgress.upsert({
    where: { locationId },
    create: {
      projectId,
      locationId,
      organizationId: organizationId ?? undefined,
    },
    update: {},
  });
}

/** Which unit layers can be selected when creating a snag. */
function unitLevelAvailability(p: UnitProgressRow | null) {
  const level1Done = !!p?.level1Done;
  const level2Done = !!p?.level2Done;
  const level3Done = !!p?.level3Done;
  const level3Skipped = !!p?.level3Skipped;
  const customerReady = !!p?.customerReady;
  const customerDone = !!p?.customerDone;
  return {
    level1Done,
    level2Done,
    level3Done,
    level3Skipped,
    customerReady,
    customerDone,
    canCreateLevel1: !level1Done,
    canCreateLevel2: level1Done && !level2Done,
    // L3 optional — only after L2, and only if not skipped / not already on customer
    canCreateLevel3: level2Done && !level3Done && !level3Skipped && !customerReady,
    canCreateCustomer: !customerDone && customerReady,
    layers: [
      {
        level: 1,
        label: level1Done ? 'L1 done' : 'L1 — open',
        enabled: !level1Done,
        done: level1Done,
      },
      {
        level: 2,
        label: !level1Done ? 'L2 locked (finish L1)' : level2Done ? 'L2 done' : 'L2 ready',
        enabled: level1Done && !level2Done,
        done: level2Done,
      },
      {
        level: 3,
        label: !level2Done
          ? 'L3 locked (finish L2)'
          : level3Skipped
            ? 'L3 skipped'
            : level3Done
              ? 'L3 done'
              : customerReady
                ? 'L3 skipped (customer path)'
                : 'L3 ready (optional)',
        enabled: level2Done && !level3Done && !level3Skipped && !customerReady,
        done: level3Done,
        optional: true,
      },
      {
        level: 4,
        label: customerDone
          ? 'Customer done'
          : !level2Done
            ? 'Customer locked'
            : customerReady
              ? 'Customer snag ready'
              : 'Customer locked (after L2 skip L3, or after L3)',
        enabled: !customerDone && customerReady,
        done: customerDone,
      },
    ],
  };
}

function assertCanCreateUnitLevel(
  p: UnitProgressRow | null,
  unitLevel: number
): { ok: true } | { ok: false; error: string } {
  const a = unitLevelAvailability(p);
  if (unitLevel === 1) {
    if (!a.canCreateLevel1) return { ok: false, error: 'L1 already done for this unit' };
    return { ok: true };
  }
  if (unitLevel === 2) {
    if (!a.canCreateLevel2) {
      return {
        ok: false,
        error: a.level1Done ? 'L2 already done for this unit' : 'Finish L1 on this unit first',
      };
    }
    return { ok: true };
  }
  if (unitLevel === 3) {
    if (!a.canCreateLevel3) {
      return {
        ok: false,
        error: !a.level2Done
          ? 'Finish L2 on this unit first'
          : a.level3Skipped || a.customerReady
            ? 'L3 was skipped — use customer'
            : 'L3 already done for this unit',
      };
    }
    return { ok: true };
  }
  if (unitLevel === 4) {
    if (!a.canCreateCustomer) {
      return {
        ok: false,
        error: 'Customer not ready — after L2 choose skip L3 → customer, or finish L3 → customer',
      };
    }
    return { ok: true };
  }
  return { ok: false, error: 'unitLevel must be 1, 2, 3, or 4' };
}

/** Projects visible in Snagger tab: enabled + (admin OR enrolled). */
export const listSnagProjects = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgFilter = buildOrganizationFilter(req);
    const configs = await prisma.snagProjectConfig.findMany({
      where: { enabled: true, ...(orgFilter.organizationId ? { organizationId: orgFilter.organizationId } : {}) },
      include: {
        project: {
          select: {
            id: true,
            name: true,
            color: true,
            isArchived: true,
            organizationId: true,
            _count: { select: { snagItems: true, snagLocations: true, snagMembers: true } },
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });

    if (isAdmin(req)) {
      res.json(configs.map((c) => ({ ...c.project, snagEnabled: true, configId: c.id })));
      return;
    }

    const my = await prisma.snagProjectMember.findMany({
      where: { userId: req.user!.userId, enrolled: true },
      select: { projectId: true, isSnagger: true, isDenager: true, isCustomer: true, isLevel2: true },
    });
    const allowed = new Map(my.map((m) => [m.projectId, m]));
    res.json(
      configs
        .filter((c) => allowed.has(c.projectId) && !c.project.isArchived)
        .map((c) => ({
          ...c.project,
          snagEnabled: true,
          configId: c.id,
          myRoles: allowed.get(c.projectId),
        })),
    );
  } catch (error: any) {
    console.error('listSnagProjects', error);
    res.status(500).json({ error: 'Failed to list snag projects' });
  }
};

async function orgHasProjectControl(organizationId?: string | null): Promise<boolean> {
  if (!organizationId) return false;
  const feature = await prisma.organizationFeature.findUnique({
    where: {
      organizationId_featureKey: {
        organizationId,
        featureKey: 'project_control',
      },
    },
    select: { enabled: true },
  });
  return !!feature?.enabled;
}

/** Org projects that can be enabled for snag (admin). */
export const listEligibleProjects = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const orgFilter = buildOrganizationFilter(req);
    const projects = await prisma.project.findMany({
      where: {
        ...orgFilter,
        isArchived: false,
      },
      select: {
        id: true,
        name: true,
        color: true,
        pcsEnabled: true,
        snagConfig: { select: { id: true, enabled: true } },
      },
      orderBy: { name: 'asc' },
    });
    res.json(projects);
  } catch (error: any) {
    console.error('listEligibleProjects', error);
    res.status(500).json({ error: 'Failed to list projects' });
  }
};

export const enableSnagProject = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const { projectId } = req.params;
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { id: true, organizationId: true, pcsEnabled: true },
    });
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    const ok = await verifyOrganizationAccess(req, project.organizationId);
    if (!ok) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
    const pcsOn = await orgHasProjectControl(project.organizationId);
    if (pcsOn && !project.pcsEnabled) {
      await prisma.project.update({
        where: { id: projectId },
        data: { pcsEnabled: true },
      });
    }

    const config = await prisma.snagProjectConfig.upsert({
      where: { projectId },
      create: {
        projectId,
        organizationId: project.organizationId ?? undefined,
        enabled: true,
      },
      update: { enabled: true },
    });

    // Auto-enroll admin as all role types for bootstrap
    await prisma.snagProjectMember.upsert({
      where: { projectId_userId: { projectId, userId: req.user!.userId } },
      create: {
        projectId,
        userId: req.user!.userId,
        enrolled: true,
        isSnagger: true,
        isDenager: true,
        isCustomer: true,
        isLevel2: true,
      },
      update: { enrolled: true },
    });

    res.json(config);
  } catch (error: any) {
    console.error('enableSnagProject', error);
    res.status(500).json({ error: 'Failed to enable snag on project' });
  }
};

export const getSnagProject = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const access = await assertProjectAccess(req, req.params.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }

    const [config, members, locations, items, unitProgressRows, levelPools] = await Promise.all([
      prisma.snagProjectConfig.findUnique({ where: { projectId: req.params.projectId } }),
      prisma.snagProjectMember.findMany({
        where: { projectId: req.params.projectId },
        include: { user: { select: userBrief } },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.snagLocation.findMany({
        where: { projectId: req.params.projectId },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      prisma.snagItem.findMany({
        where: { projectId: req.params.projectId },
        include: {
          location: { select: { id: true, name: true, type: true, parentId: true } },
          createdBy: { select: userBrief },
          denager: { select: userBrief },
          approver: { select: userBrief },
          _count: { select: { iterations: true, attachments: true, decisions: true } },
        },
        orderBy: { updatedAt: 'desc' },
      }),
      prisma.snagUnitProgress.findMany({
        where: { projectId: req.params.projectId },
      }),
      prisma.snagLevelPool.findMany({
        where: { projectId: req.params.projectId },
        include: { user: { select: userBrief } },
        orderBy: [{ unitLevel: 'asc' }, { role: 'asc' }],
      }),
    ]);

    if (!config?.enabled) {
      res.status(404).json({ error: 'Snag not enabled on this project' });
      return;
    }

    const denagers = members.filter((m) => m.enrolled && m.isDenager);
    const unitProgress: Record<string, ReturnType<typeof unitLevelAvailability>> = {};
    for (const loc of locations) {
      const row = unitProgressRows.find((p) => p.locationId === loc.id) || null;
      unitProgress[loc.id] = unitLevelAvailability(row);
    }

    // Unit board: units/areas with status color for UI
    const unitLike = locations.filter((l) => l.type === 'unit' || l.type === 'lobby' || l.type === 'area');
    const unitBoard = unitLike.map((loc) => {
      const prog = unitProgress[loc.id];
      const locItems = items.filter((i) => i.locationId === loc.id);
      const open = locItems.filter((i) => i.status !== 'closed' && i.status !== 'rejected');
      const needsDenage = open.some((i) =>
        ['awaiting_denage', 'clarification'].includes(i.status)
      );
      const waitingApproval = open.some((i) => i.status === 'awaiting_verify');
      let statusColor: 'green' | 'blue' | 'red' | 'slate' = 'slate';
      if (prog?.customerDone) statusColor = 'green';
      else if (needsDenage) statusColor = 'red';
      else if (waitingApproval || prog?.level1Done || prog?.level2Done || open.length > 0) {
        statusColor = 'blue';
      }
      const parent = loc.parentId ? locations.find((p) => p.id === loc.parentId) : null;
      return {
        id: loc.id,
        name: loc.name,
        type: loc.type,
        parentId: loc.parentId,
        parentName: parent?.name || null,
        parentType: parent?.type || null,
        statusColor,
        openCount: open.length,
        totalCount: locItems.length,
        progress: prog,
      };
    });

    // Level pools grouped for create form
    type PoolUser = { id: string; name: string; email: string };
    const poolsByLevel: Record<
      number,
      {
        snaggers: PoolUser[];
        denagers: PoolUser[];
        approvers: PoolUser[];
        approversCivil: PoolUser[];
        approversMep: PoolUser[];
      }
    > = {};
    for (const lvl of [1, 2, 3, 4]) {
      poolsByLevel[lvl] = { snaggers: [], denagers: [], approvers: [], approversCivil: [], approversMep: [] };
    }
    for (const row of levelPools) {
      const bucket =
        poolsByLevel[row.unitLevel] ||
        (poolsByLevel[row.unitLevel] = { snaggers: [], denagers: [], approvers: [], approversCivil: [], approversMep: [] });
      if (row.role === 'snagger') bucket.snaggers.push(row.user);
      if (row.role === 'denager') bucket.denagers.push(row.user);
      if (row.role === 'approver') {
        bucket.approvers.push(row.user);
        bucket.approversCivil.push(row.user);
        bucket.approversMep.push(row.user);
      }
      if (row.role === 'approver_civil') {
        bucket.approversCivil.push(row.user);
        bucket.approvers.push(row.user);
      }
      if (row.role === 'approver_mep') {
        bucket.approversMep.push(row.user);
        bucket.approvers.push(row.user);
      }
    }

    const dashboard = {
      total: items.length,
      civil: items.filter((item) => snagTrade(item.category) === 'civil').length,
      mep: items.filter((item) => snagTrade(item.category) === 'mep').length,
      yetToStart: items.filter((item) => ['awaiting_denage', 'awaiting_customer'].includes(item.status)).length,
      underProgress: items.filter((item) =>
        ['clarification', 'awaiting_verify', 'verified', 'awaiting_creator_final'].includes(item.status),
      ).length,
      done: items.filter((item) => item.status === 'closed').length,
      rejected: items.filter((item) => item.status === 'rejected').length,
    };

    res.json({
      project: access.project,
      config,
      myMembership: access.membership,
      members,
      denagers,
      locations,
      items,
      unitProgress,
      unitBoard,
      levelPools,
      poolsByLevel,
      levelNames: getSnagLevelNames(req.params.projectId),
      dashboard,
    });
  } catch (error: any) {
    console.error('getSnagProject', error);
    res.status(500).json({ error: 'Failed to load snag project' });
  }
};

/** Replace level-wise people pools for a project (admin). Body: { pools: [{ unitLevel, role, userId }] } */
export const upsertSnagLevelPools = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const access = await assertProjectAccess(req, req.params.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }

    const pools = Array.isArray(req.body?.pools) ? req.body.pools : [];
    const cleaned = pools.filter(
      (p: any) =>
        p?.userId &&
        [1, 2, 3, 4].includes(Number(p.unitLevel)) &&
        ['snagger', 'denager', 'approver', 'approver_civil', 'approver_mep'].includes(String(p.role))
    );

    // Ensure users are enrolled
    for (const p of cleaned) {
      await prisma.snagProjectMember.upsert({
        where: {
          projectId_userId: { projectId: req.params.projectId, userId: p.userId },
        },
        create: {
          projectId: req.params.projectId,
          userId: p.userId,
          enrolled: true,
          isSnagger: p.role === 'snagger',
          isDenager: p.role === 'denager',
          isCustomer: Number(p.unitLevel) === 4,
        },
        update: {
          enrolled: true,
          ...(p.role === 'snagger' ? { isSnagger: true } : {}),
          ...(p.role === 'denager' ? { isDenager: true } : {}),
          ...(Number(p.unitLevel) === 4 ? { isCustomer: true } : {}),
        },
      });
    }

    await prisma.snagLevelPool.deleteMany({ where: { projectId: req.params.projectId } });
    if (cleaned.length > 0) {
      await prisma.snagLevelPool.createMany({
        data: cleaned.map((p: any) => ({
          projectId: req.params.projectId,
          userId: p.userId,
          unitLevel: Number(p.unitLevel),
          role: String(p.role),
        })),
      });
    }

    const rows = await prisma.snagLevelPool.findMany({
      where: { projectId: req.params.projectId },
      include: { user: { select: userBrief } },
      orderBy: [{ unitLevel: 'asc' }, { role: 'asc' }],
    });
    res.json(rows);
  } catch (error: any) {
    console.error('upsertSnagLevelPools', error);
    res.status(500).json({ error: 'Failed to save level pools' });
  }
};

export const updateSnagLevelNames = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const access = await assertProjectAccess(req, req.params.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }
    const names = saveSnagLevelNames(req.params.projectId, req.body?.levelNames || req.body || {});
    res.json({ levelNames: names });
  } catch (error: any) {
    console.error('updateSnagLevelNames', error);
    res.status(500).json({ error: 'Failed to rename levels' });
  }
};

export const upsertSnagMembers = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const access = await assertProjectAccess(req, req.params.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }

    const members = Array.isArray(req.body?.members) ? req.body.members : [];
    const results = [];
    for (const m of members) {
      if (!m?.userId) continue;
      const row = await prisma.snagProjectMember.upsert({
        where: {
          projectId_userId: { projectId: req.params.projectId, userId: m.userId },
        },
        create: {
          projectId: req.params.projectId,
          userId: m.userId,
          enrolled: m.enrolled !== false,
          isSnagger: !!m.isSnagger,
          isDenager: !!m.isDenager,
          isCustomer: !!m.isCustomer,
          isLevel2: !!m.isLevel2,
        },
        update: {
          enrolled: m.enrolled !== false,
          isSnagger: !!m.isSnagger,
          isDenager: !!m.isDenager,
          isCustomer: !!m.isCustomer,
          isLevel2: !!m.isLevel2,
        },
        include: { user: { select: userBrief } },
      });
      results.push(row);
    }
    res.json(results);
  } catch (error: any) {
    console.error('upsertSnagMembers', error);
    res.status(500).json({ error: 'Failed to update snag members' });
  }
};

export const createSnagLocation = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const access = await assertProjectAccess(req, req.params.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }

    const { name, type, parentId, sortOrder } = req.body || {};
    if (!name || !type) {
      res.status(400).json({ error: 'name and type are required' });
      return;
    }
    const allowed = ['building', 'floor', 'lobby', 'unit', 'area'];
    if (!allowed.includes(type)) {
      res.status(400).json({ error: `type must be one of ${allowed.join(', ')}` });
      return;
    }

    const loc = await prisma.snagLocation.create({
      data: {
        projectId: req.params.projectId,
        organizationId: access.project.organizationId ?? undefined,
        name: String(name).trim(),
        type,
        parentId: parentId || null,
        sortOrder: typeof sortOrder === 'number' ? sortOrder : 0,
      },
    });
    res.status(201).json(loc);
  } catch (error: any) {
    console.error('createSnagLocation', error);
    res.status(500).json({ error: 'Failed to create location' });
  }
};

export const createSnagItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const access = await assertProjectAccess(req, req.params.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }
    if (!isAdmin(req) && !access.membership?.isSnagger) {
      res.status(403).json({ error: 'Snagger role required' });
      return;
    }

    const {
      title,
      description,
      category,
      locationId,
      denagerId,
      approverId,
      vendorName,
      photoUrl,
      unitLevel: unitLevelRaw,
    } = req.body || {};
    if (!title || !locationId) {
      res.status(400).json({ error: 'title and locationId are required' });
      return;
    }
    const unitLevel = Number(unitLevelRaw ?? 1);
    if (![1, 2, 3, 4].includes(unitLevel)) {
      res.status(400).json({ error: 'unitLevel must be 1–4 (L1, L2, L3 optional, Customer)' });
      return;
    }
    if (!photoUrl || typeof photoUrl !== 'string') {
      res.status(400).json({ error: 'Photo is mandatory' });
      return;
    }

    const location = await prisma.snagLocation.findFirst({
      where: { id: locationId, projectId: req.params.projectId },
    });
    if (!location) {
      res.status(400).json({ error: 'Location not in this project' });
      return;
    }

    const progress = await getOrCreateUnitProgress(
      req.params.projectId,
      locationId,
      access.project.organizationId
    );
    const levelGate = assertCanCreateUnitLevel(progress, unitLevel);
    if (!levelGate.ok) {
      res.status(400).json({ error: levelGate.error, unitProgress: unitLevelAvailability(progress) });
      return;
    }

    // Prefer level pool when configured; else enrolled denager
    if (unitLevel !== 4) {
      if (!denagerId) {
        res.status(400).json({ error: 'Assign a denager' });
        return;
      }
      const poolDenagers = await prisma.snagLevelPool.findMany({
        where: {
          projectId: req.params.projectId,
          unitLevel,
          role: 'denager',
        },
        select: { userId: true },
      });
      if (poolDenagers.length > 0) {
        if (!poolDenagers.some((p) => p.userId === denagerId)) {
          res.status(400).json({ error: 'Denager must be from this level’s assigned list' });
          return;
        }
      } else {
        const denagerMember = await prisma.snagProjectMember.findUnique({
          where: { projectId_userId: { projectId: req.params.projectId, userId: denagerId } },
        });
        if (!denagerMember?.enrolled || !denagerMember.isDenager) {
          res.status(400).json({ error: 'Selected user is not a denager on this project' });
          return;
        }
      }
    }

    const trade = snagTrade(category);
    const tradeRole = trade === 'mep' ? 'approver_mep' : 'approver_civil';
    const poolApprovers = await prisma.snagLevelPool.findMany({
      where: {
        projectId: req.params.projectId,
        unitLevel,
        role: { in: [tradeRole, 'approver'] },
      },
      select: { userId: true, role: true },
    });
    const tradeApprovers = poolApprovers.filter((row) => row.role === tradeRole);
    const fallbackApprovers = poolApprovers.filter((row) => row.role === 'approver');
    const allowedApprovers = (tradeApprovers.length ? tradeApprovers : fallbackApprovers).map((row) => row.userId);

    let resolvedApprover = approverId || req.user!.userId;
    if (approverId && allowedApprovers.length && !allowedApprovers.includes(String(approverId))) {
      res.status(400).json({ error: `Approver must be from this level’s ${trade === 'mep' ? 'MEP' : 'Civil'} list` });
      return;
    }
    if (!approverId && allowedApprovers.length === 1) {
      resolvedApprover = allowedApprovers[0];
    }

    const titleTrim = String(title).trim();
    const vendor = vendorName ? String(vendorName).trim() : null;
    const isCustomerLayer = unitLevel === 4;

    const item = await prisma.snagItem.create({
      data: {
        projectId: req.params.projectId,
        organizationId: access.project.organizationId ?? undefined,
        locationId,
        title: titleTrim,
        description: description ? String(description) : null,
        category: trade,
        vendorName: vendor,
        unitLevel,
        status: isCustomerLayer ? 'awaiting_customer' : 'awaiting_denage',
        currentLevel: isCustomerLayer ? 3 : 1,
        createdById: req.user!.userId,
        denagerId: isCustomerLayer ? null : denagerId,
        approverId: resolvedApprover,
        readyForCustomer: isCustomerLayer,
        attachments: {
          create: [
            {
              kind: isCustomerLayer ? 'other' : 'defect',
              url: String(photoUrl),
              uploadedById: req.user!.userId,
            },
          ],
        },
      },
      include: {
        location: true,
        createdBy: { select: userBrief },
        denager: { select: userBrief },
        approver: { select: userBrief },
        attachments: true,
      },
    });

    if (isCustomerLayer) {
      res.status(201).json({
        ...item,
        unitProgress: unitLevelAvailability(progress),
      });
      return;
    }

    const denageTask = await createDenageTask({
      snagId: item.id,
      title: `L${unitLevel}: ${titleTrim}`,
      vendorName: vendor,
      projectId: item.projectId,
      organizationId: item.organizationId,
      creatorId: req.user!.userId,
      denagerId,
      reason: `Unit layer L${unitLevel} — snag assigned to you for denage`,
    });
    const withTask = await prisma.snagItem.update({
      where: { id: item.id },
      data: { denageTaskId: denageTask.id },
      include: {
        location: true,
        createdBy: { select: userBrief },
        denager: { select: userBrief },
        approver: { select: userBrief },
        attachments: true,
      },
    });

    res.status(201).json({
      ...withTask,
      denageTask: { id: denageTask.id, assigneeId: denagerId },
      unitProgress: unitLevelAvailability(progress),
    });
  } catch (error: any) {
    console.error('createSnagItem', error);
    res.status(500).json({ error: 'Failed to create snag' });
  }
};

export const getSnagItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const item = await prisma.snagItem.findUnique({
      where: { id: req.params.id },
      include: {
        location: true,
        project: { select: { id: true, name: true, organizationId: true } },
        createdBy: { select: userBrief },
        denager: { select: userBrief },
        approver: { select: userBrief },
        iterations: {
          orderBy: { sequence: 'asc' },
          include: {
            denager: { select: userBrief },
            attachments: true,
          },
        },
        attachments: true,
        decisions: {
          orderBy: { createdAt: 'asc' },
          include: { actor: { select: userBrief } },
        },
      },
    });
    if (!item) {
      res.status(404).json({ error: 'Snag not found' });
      return;
    }
    const access = await assertProjectAccess(req, item.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }

    const [denagers, progress] = await Promise.all([
      prisma.snagProjectMember.findMany({
        where: { projectId: item.projectId, enrolled: true, isDenager: true },
        include: { user: { select: userBrief } },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.snagUnitProgress.findUnique({ where: { locationId: item.locationId } }),
    ]);

    res.json({
      ...item,
      denagers,
      unitProgress: unitLevelAvailability(progress),
      levelNames: getSnagLevelNames(item.projectId),
    });
  } catch (error: any) {
    console.error('getSnagItem', error);
    res.status(500).json({ error: 'Failed to load snag' });
  }
};

/** Reassign denager (same person suggested after fail). */
export const assignSnagDenager = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const item = await prisma.snagItem.findUnique({ where: { id: req.params.id } });
    if (!item) {
      res.status(404).json({ error: 'Snag not found' });
      return;
    }
    const access = await assertProjectAccess(req, item.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }
    const canAssign =
      isAdmin(req) ||
      item.createdById === req.user!.userId ||
      item.approverId === req.user!.userId;
    if (!canAssign) {
      res.status(403).json({ error: 'Only creator / approver can assign denager' });
      return;
    }
    if (!['awaiting_denage', 'clarification'].includes(item.status)) {
      res.status(400).json({ error: 'Can only assign while awaiting denage' });
      return;
    }
    const denagerId = String(req.body?.denagerId || '');
    if (!denagerId) {
      res.status(400).json({ error: 'denagerId required' });
      return;
    }
    const member = await prisma.snagProjectMember.findUnique({
      where: { projectId_userId: { projectId: item.projectId, userId: denagerId } },
    });
    if (!member?.enrolled || !member.isDenager) {
      res.status(400).json({ error: 'User is not a denager on this project' });
      return;
    }
    // Close previous denage task if reassigning
    if (item.denageTaskId && denagerId !== item.denagerId) {
      await completeSnagTask(item.denageTaskId);
    }

    let denageTaskId = item.denageTaskId;
    const needsNewTask = !item.denageTaskId || denagerId !== item.denagerId;
    if (needsNewTask) {
      const denageTask = await createDenageTask({
        snagId: item.id,
        title: item.title,
        vendorName: item.vendorName,
        projectId: item.projectId,
        organizationId: item.organizationId,
        creatorId: item.createdById,
        denagerId,
        reason: 'Snag assigned to you for denage',
      });
      denageTaskId = denageTask.id;
    }

    const updated = await prisma.snagItem.update({
      where: { id: item.id },
      data: {
        denagerId,
        status: 'awaiting_denage',
        currentLevel: 1,
        denageTaskId,
      },
      include: { denager: { select: userBrief } },
    });
    res.json({ ...updated, denageTaskId });
  } catch (error: any) {
    console.error('assignSnagDenager', error);
    res.status(500).json({ error: 'Failed to assign denager' });
  }
};

/** Assigned denager only — mandatory photo → creates verify task for creator/approver. */
export const submitSnagProof = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const item = await prisma.snagItem.findUnique({ where: { id: req.params.id } });
    if (!item) {
      res.status(404).json({ error: 'Snag not found' });
      return;
    }
    const access = await assertProjectAccess(req, item.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }

    // Only the assigned denager — not creator, not admin, not anyone else
    if (!item.denagerId || item.denagerId !== req.user!.userId) {
      res.status(403).json({ error: 'Only the assigned denager can densag / update this' });
      return;
    }
    if (!['awaiting_denage', 'clarification'].includes(item.status)) {
      res.status(400).json({ error: `Cannot densag from status ${item.status}` });
      return;
    }

    const { remarks, photoUrl } = req.body || {};
    if (!photoUrl || typeof photoUrl !== 'string') {
      res.status(400).json({ error: 'Photo is mandatory for denage' });
      return;
    }

    const last = await prisma.snagIteration.findFirst({
      where: { snagId: item.id },
      orderBy: { sequence: 'desc' },
      select: { sequence: true },
    });
    const sequence = (last?.sequence ?? 0) + 1;
    const verifyAssigneeId = item.approverId || item.createdById;

    const iteration = await prisma.snagIteration.create({
      data: {
        snagId: item.id,
        sequence,
        denagerId: req.user!.userId,
        remarks: remarks ? String(remarks) : null,
        attachments: {
          create: [
            {
              snagId: item.id,
              kind: 'proof',
              url: String(photoUrl),
              uploadedById: req.user!.userId,
            },
          ],
        },
      },
      include: { attachments: true, denager: { select: userBrief } },
    });

    // Denager's assignment task done; create verify task for creator/approver
    await completeSnagTask(item.denageTaskId);

    const task = await createVerifyTask({
      snagId: item.id,
      title: item.title,
      vendorName: item.vendorName,
      projectId: item.projectId,
      organizationId: item.organizationId,
      creatorId: item.createdById,
      assigneeId: verifyAssigneeId,
      remarks: remarks ? String(remarks) : null,
    });

    const updated = await prisma.snagItem.update({
      where: { id: item.id },
      data: {
        status: 'awaiting_verify',
        currentLevel: 2,
        denageTaskId: null,
        verifyTaskId: task.id,
      },
      include: {
        denager: { select: userBrief },
        approver: { select: userBrief },
        createdBy: { select: userBrief },
      },
    });

    res.json({
      item: updated,
      iteration,
      verifyTask: { id: task.id, assigneeId: verifyAssigneeId, creatorId: item.createdById },
    });
  } catch (error: any) {
    console.error('submitSnagProof', error);
    res.status(500).json({ error: 'Failed to submit denage' });
  }
};

async function completeSnagTask(taskId: string | null | undefined) {
  if (!taskId) return;
  try {
    await prisma.task.update({
      where: { id: taskId },
      data: { status: 'completed' },
    });
  } catch (e) {
    console.warn('completeSnagTask', taskId, e);
  }
}

const completeVerifyTask = completeSnagTask;

/**
 * Level-wise actions only (no bypass):
 * - verify (awaiting_verify): pass | fail | clarify — creator/approver; completes verify task
 * - customer (awaiting_customer): accept | reject — customer role
 * - creator_final (awaiting_creator_final): accept — creator closes
 */
export const decideSnagLevel = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const item = await prisma.snagItem.findUnique({ where: { id: req.params.id } });
    if (!item) {
      res.status(404).json({ error: 'Snag not found' });
      return;
    }
    const access = await assertProjectAccess(req, item.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }

    const action = String(req.body?.action || req.body?.decision || '');
    const reason = req.body?.reason ? String(req.body.reason) : null;
    const denagerId = req.body?.denagerId ? String(req.body.denagerId) : item.denagerId;

    // —— Verify denage (after densager submit) ——
    if (item.status === 'awaiting_verify' || item.status === 'clarification') {
      const canVerify =
        isAdmin(req) ||
        item.createdById === req.user!.userId ||
        item.approverId === req.user!.userId;
      if (!canVerify) {
        res.status(403).json({ error: 'Only creator / approver can verify denage' });
        return;
      }
      if (item.status === 'clarification' && action !== 'pass' && action !== 'fail' && action !== 'clarify') {
        // allow denager to resubmit via proof endpoint; verify stays for approver
      }

      if (action === 'pass' || action === 'accept') {
        await completeVerifyTask(item.verifyTaskId);
        const layer = item.unitLevel || 1;

        // Mark this unit layer done
        const progressPatch: Record<string, boolean> = {};
        if (layer === 1) progressPatch.level1Done = true;
        if (layer === 2) progressPatch.level2Done = true;
        if (layer === 3) {
          progressPatch.level3Done = true;
          progressPatch.customerReady = true; // after L3 → customer ready
        }

        // L1: close immediately (next layer unlocks). L2/L3: stay verified for next options.
        const nextStatus = layer === 1 ? 'closed' : 'verified';
        const [decisionRow, updated] = await prisma.$transaction([
          prisma.snagDecision.create({
            data: {
              snagId: item.id,
              level: layer,
              decision: 'pass',
              reason,
              actorId: req.user!.userId,
            },
            include: { actor: { select: userBrief } },
          }),
          prisma.snagItem.update({
            where: { id: item.id },
            data: {
              status: nextStatus,
              currentLevel: 2,
              verifyTaskId: null,
              ...(nextStatus === 'closed' ? { closedAt: new Date() } : {}),
            },
          }),
          prisma.snagUnitProgress.upsert({
            where: { locationId: item.locationId },
            create: {
              projectId: item.projectId,
              locationId: item.locationId,
              organizationId: item.organizationId ?? undefined,
              ...progressPatch,
            },
            update: progressPatch,
          }),
        ]);
        const progress = await prisma.snagUnitProgress.findUnique({
          where: { locationId: item.locationId },
        });
        res.json({
          item: updated,
          decision: decisionRow,
          unitProgress: unitLevelAvailability(progress),
          nextOptions:
            layer === 1
              ? { message: 'L1 done — L2 ready for this unit' }
              : layer === 2
                ? {
                    message: 'L2 done — L3 is optional, or skip to customer',
                    canSkipL3ToCustomer: true,
                    canDoL3: true,
                  }
                : { message: 'L3 done — customer snag ready', canGoCustomer: true },
        });
        return;
      }
      if (action === 'fail' || action === 'reject' || action === 'snag_again') {
        await completeVerifyTask(item.verifyTaskId);
        const nextDenagerId = denagerId || item.denagerId;
        let newDenageTaskId: string | null = null;
        if (nextDenagerId) {
          const denageTask = await createDenageTask({
            snagId: item.id,
            title: item.title,
            vendorName: item.vendorName,
            projectId: item.projectId,
            organizationId: item.organizationId,
            creatorId: item.createdById,
            denagerId: nextDenagerId,
            reason: reason || 'Snag again — densag required',
          });
          newDenageTaskId = denageTask.id;
        }
        const [decisionRow, updated] = await prisma.$transaction([
          prisma.snagDecision.create({
            data: { snagId: item.id, level: 2, decision: 'fail', reason, actorId: req.user!.userId },
            include: { actor: { select: userBrief } },
          }),
          prisma.snagItem.update({
            where: { id: item.id },
            data: {
              status: 'awaiting_denage',
              currentLevel: 1,
              verifyTaskId: null,
              denageTaskId: newDenageTaskId,
              denagerId: nextDenagerId,
            },
            include: { denager: { select: userBrief } },
          }),
        ]);
        res.json({ item: updated, decision: decisionRow, suggestedDenagerId: updated.denagerId });
        return;
      }
      if (action === 'clarify') {
        const nextDenagerId = item.denagerId;
        let newDenageTaskId: string | null = item.denageTaskId;
        if (nextDenagerId) {
          const denageTask = await createDenageTask({
            snagId: item.id,
            title: item.title,
            vendorName: item.vendorName,
            projectId: item.projectId,
            organizationId: item.organizationId,
            creatorId: item.createdById,
            denagerId: nextDenagerId,
            reason: reason || 'Clarification requested — densag / update required',
          });
          newDenageTaskId = denageTask.id;
        }
        const [decisionRow, updated] = await prisma.$transaction([
          prisma.snagDecision.create({
            data: { snagId: item.id, level: 2, decision: 'clarify', reason, actorId: req.user!.userId },
            include: { actor: { select: userBrief } },
          }),
          prisma.snagItem.update({
            where: { id: item.id },
            data: {
              status: 'clarification',
              currentLevel: 2,
              denageTaskId: newDenageTaskId,
            },
          }),
        ]);
        res.json({ item: updated, decision: decisionRow });
        return;
      }
      res.status(400).json({ error: 'Use pass, fail, or clarify' });
      return;
    }

    // —— Optional customer visit ——
    if (item.status === 'awaiting_customer') {
      const okCustomer = isAdmin(req) || !!access.membership?.isCustomer;
      if (!okCustomer) {
        res.status(403).json({ error: 'Customer role required' });
        return;
      }
      if (action === 'accept' || action === 'pass' || action === 'satisfied') {
        const [decisionRow, updated] = await prisma.$transaction([
          prisma.snagDecision.create({
            data: { snagId: item.id, level: 3, decision: 'accept', reason, actorId: req.user!.userId },
            include: { actor: { select: userBrief } },
          }),
          prisma.snagItem.update({
            where: { id: item.id },
            data: { status: 'awaiting_creator_final', currentLevel: 3 },
          }),
        ]);
        res.json({ item: updated, decision: decisionRow });
        return;
      }
      if (action === 'reject' || action === 'fail' || action === 'not_satisfied') {
        const nextDenagerId = denagerId || item.denagerId;
        let newDenageTaskId: string | null = null;
        if (nextDenagerId) {
          const denageTask = await createDenageTask({
            snagId: item.id,
            title: item.title,
            vendorName: item.vendorName,
            projectId: item.projectId,
            organizationId: item.organizationId,
            creatorId: item.createdById,
            denagerId: nextDenagerId,
            reason: reason || 'Customer not satisfied — densag again',
          });
          newDenageTaskId = denageTask.id;
        }
        const [decisionRow, updated] = await prisma.$transaction([
          prisma.snagDecision.create({
            data: { snagId: item.id, level: 3, decision: 'reject', reason, actorId: req.user!.userId },
            include: { actor: { select: userBrief } },
          }),
          prisma.snagItem.update({
            where: { id: item.id },
            data: {
              status: 'awaiting_denage',
              currentLevel: 1,
              readyForCustomer: false,
              denagerId: nextDenagerId,
              denageTaskId: newDenageTaskId,
            },
            include: { denager: { select: userBrief } },
          }),
        ]);
        res.json({ item: updated, decision: decisionRow, suggestedDenagerId: updated.denagerId });
        return;
      }
      res.status(400).json({ error: 'Customer: accept or reject only' });
      return;
    }

    // —— Creator final approval ——
    if (item.status === 'awaiting_creator_final') {
      const okCreator = isAdmin(req) || item.createdById === req.user!.userId;
      if (!okCreator) {
        res.status(403).json({ error: 'Creator final approval required' });
        return;
      }
      if (action === 'accept' || action === 'pass' || action === 'close') {
        const [decisionRow, updated] = await prisma.$transaction([
          prisma.snagDecision.create({
            data: { snagId: item.id, level: 3, decision: 'creator_final', reason, actorId: req.user!.userId },
            include: { actor: { select: userBrief } },
          }),
          prisma.snagItem.update({
            where: { id: item.id },
            data: { status: 'closed', currentLevel: 4, closedAt: new Date() },
          }),
          prisma.snagUnitProgress.upsert({
            where: { locationId: item.locationId },
            create: {
              projectId: item.projectId,
              locationId: item.locationId,
              organizationId: item.organizationId ?? undefined,
              level1Done: true,
              level2Done: true,
              customerReady: true,
              customerDone: true,
            },
            update: { customerDone: true },
          }),
        ]);
        const progress = await prisma.snagUnitProgress.findUnique({
          where: { locationId: item.locationId },
        });
        res.json({
          item: updated,
          decision: decisionRow,
          unitProgress: unitLevelAvailability(progress),
        });
        return;
      }
      res.status(400).json({ error: 'Creator: accept to close only' });
      return;
    }

    res.status(400).json({
      error: `No decision available at status ${item.status}. Follow level order.`,
    });
  } catch (error: any) {
    console.error('decideSnagLevel', error);
    res.status(500).json({ error: 'Failed to record decision' });
  }
};

/**
 * After L2/L3 verify pass:
 * - mode=skip_l3_customer → skip optional L3, mark customer ready (unit)
 * - mode=customer → mark customer ready (after L3, or after L2 skip)
 * - mode=close_layer → just close this snag row; L3 stays available if L2 done
 */
export const markSnagCustomerReady = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const item = await prisma.snagItem.findUnique({ where: { id: req.params.id } });
    if (!item) {
      res.status(404).json({ error: 'Snag not found' });
      return;
    }
    const access = await assertProjectAccess(req, item.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }
    const can =
      isAdmin(req) ||
      item.createdById === req.user!.userId ||
      item.approverId === req.user!.userId;
    if (!can) {
      res.status(403).json({ error: 'Creator / approver only' });
      return;
    }
    if (item.status !== 'verified') {
      res.status(400).json({ error: 'Only after denage is verified' });
      return;
    }

    const mode = String(req.body?.mode || 'customer');
    const layer = item.unitLevel || 1;

    if (mode === 'close_layer' || mode === 'close') {
      const updated = await prisma.snagItem.update({
        where: { id: item.id },
        data: { status: 'closed', closedAt: new Date() },
      });
      await prisma.snagDecision.create({
        data: {
          snagId: item.id,
          level: layer,
          decision: 'close_layer',
          reason: req.body?.reason ? String(req.body.reason) : null,
          actorId: req.user!.userId,
        },
      });
      const progress = await prisma.snagUnitProgress.findUnique({
        where: { locationId: item.locationId },
      });
      res.json({ item: updated, unitProgress: unitLevelAvailability(progress) });
      return;
    }

    // Skip optional L3 after L2 → customer ready
    if (mode === 'skip_l3_customer' || (mode === 'customer' && layer === 2)) {
      if (layer !== 2 && mode === 'skip_l3_customer') {
        res.status(400).json({ error: 'Skip L3 only after L2' });
        return;
      }
      await prisma.snagUnitProgress.upsert({
        where: { locationId: item.locationId },
        create: {
          projectId: item.projectId,
          locationId: item.locationId,
          organizationId: item.organizationId ?? undefined,
          level1Done: true,
          level2Done: true,
          level3Skipped: true,
          customerReady: true,
        },
        update: {
          level3Skipped: true,
          customerReady: true,
        },
      });
      const updated = await prisma.snagItem.update({
        where: { id: item.id },
        data: { status: 'closed', closedAt: new Date(), readyForCustomer: true },
      });
      await prisma.snagDecision.create({
        data: {
          snagId: item.id,
          level: 2,
          decision: 'skip_l3_customer',
          reason: null,
          actorId: req.user!.userId,
        },
      });
      const progress = await prisma.snagUnitProgress.findUnique({
        where: { locationId: item.locationId },
      });
      res.json({
        item: updated,
        unitProgress: unitLevelAvailability(progress),
        message: 'L3 skipped — customer snag ready for this unit',
      });
      return;
    }

    // After L3 (or general): mark customer ready and close this snag
    await prisma.snagUnitProgress.upsert({
      where: { locationId: item.locationId },
      create: {
        projectId: item.projectId,
        locationId: item.locationId,
        organizationId: item.organizationId ?? undefined,
        level1Done: true,
        level2Done: true,
        level3Done: layer >= 3,
        customerReady: true,
      },
      update: { customerReady: true },
    });
    const updated = await prisma.snagItem.update({
      where: { id: item.id },
      data: { status: 'closed', closedAt: new Date(), readyForCustomer: true },
    });
    await prisma.snagDecision.create({
      data: {
        snagId: item.id,
        level: layer,
        decision: 'ready_customer',
        reason: null,
        actorId: req.user!.userId,
      },
    });
    const progress = await prisma.snagUnitProgress.findUnique({
      where: { locationId: item.locationId },
    });
    res.json({
      item: updated,
      unitProgress: unitLevelAvailability(progress),
      message: 'Customer snag ready for this unit',
    });
  } catch (error: any) {
    console.error('markSnagCustomerReady', error);
    res.status(500).json({ error: 'Failed to update customer ready' });
  }
};

/** Excel template: Tower/Building → Floor → Unit/Lobby/Area */
export const downloadSnagLocationTemplate = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Locations');
    sheet.columns = [
      { header: 'Tower / Building', key: 'tower', width: 22 },
      { header: 'Floor', key: 'floor', width: 14 },
      { header: 'Type', key: 'type', width: 12 },
      { header: 'Name', key: 'name', width: 18 },
      { header: 'Sort Order', key: 'sort', width: 12 },
    ];
    sheet.addRows([
      { tower: 'Tower A', floor: 'Ground', type: 'lobby', name: 'Main Lobby', sort: 1 },
      { tower: 'Tower A', floor: 'Ground', type: 'unit', name: 'Shop 1', sort: 2 },
      { tower: 'Tower A', floor: '1', type: 'unit', name: '101', sort: 1 },
      { tower: 'Tower A', floor: '1', type: 'unit', name: '102', sort: 2 },
      { tower: 'Tower A', floor: '2', type: 'unit', name: '201', sort: 1 },
      { tower: 'Tower B', floor: '1', type: 'unit', name: 'B-101', sort: 1 },
      { tower: 'Tower B', floor: '1', type: 'area', name: 'Corridor', sort: 10 },
    ]);

    const inst = workbook.addWorksheet('Instructions');
    inst.columns = [
      { header: 'Column', key: 'c', width: 20 },
      { header: 'Required', key: 'r', width: 10 },
      { header: 'Description', key: 'd', width: 70 },
    ];
    inst.addRows([
      {
        c: 'Tower / Building',
        r: 'Yes',
        d: 'Block / tower / building name. Created once per distinct value.',
      },
      { c: 'Floor', r: 'Yes', d: 'Floor name under that tower (e.g. Ground, 1, 2, Basement).' },
      {
        c: 'Type',
        r: 'Yes',
        d: 'unit | lobby | area (what sits on the floor). Default: unit.',
      },
      { c: 'Name', r: 'Yes', d: 'Unit / lobby / area name (e.g. 101, Main Lobby).' },
      { c: 'Sort Order', r: 'No', d: 'Optional number for display order on that floor.' },
    ]);

    const buf = await workbook.xlsx.writeBuffer();
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="snag_units_import_template.xlsx"'
    );
    res.send(Buffer.from(buf as ArrayBuffer));
  } catch (error: any) {
    console.error('downloadSnagLocationTemplate', error);
    res.status(500).json({ error: 'Failed to download template' });
  }
};

/** Import tower → floor → unit/lobby/area from Excel */
export const importSnagLocations = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const access = await assertProjectAccess(req, req.params.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }
    const file = (req as any).file;
    if (!file?.buffer) {
      res.status(400).json({ error: 'Upload an Excel .xlsx file' });
      return;
    }

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(file.buffer);
    const sheet =
      workbook.getWorksheet('Locations') ||
      workbook.worksheets.find((w) => w.name.toLowerCase().includes('location')) ||
      workbook.worksheets[0];
    if (!sheet) {
      res.status(400).json({ error: 'No worksheet found' });
      return;
    }

    const rows = sheetToJson(sheet);
    const norm = (v: unknown) => String(v ?? '').trim();
    const pick = (row: Record<string, unknown>, keys: string[]) => {
      for (const k of Object.keys(row)) {
        const lk = k.toLowerCase().replace(/\s+/g, '');
        if (keys.some((x) => lk.includes(x))) return norm(row[k]);
      }
      return '';
    };

    let created = 0;
    let skipped = 0;
    const errors: string[] = [];
    const buildingCache = new Map<string, string>();
    const floorCache = new Map<string, string>();

    const existing = await prisma.snagLocation.findMany({
      where: { projectId: req.params.projectId },
    });
    for (const loc of existing) {
      if (loc.type === 'building') buildingCache.set(loc.name.toLowerCase(), loc.id);
    }
    for (const loc of existing) {
      if (loc.type === 'floor' && loc.parentId) {
        floorCache.set(`${loc.parentId}::${loc.name.toLowerCase()}`, loc.id);
      }
    }

    const orgId = access.project.organizationId ?? undefined;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const tower = pick(row, ['tower', 'building', 'block']);
      const floor = pick(row, ['floor']);
      let type = pick(row, ['type']).toLowerCase() || 'unit';
      const name = pick(row, ['name', 'unit', 'lobby', 'area']);
      const sortRaw = pick(row, ['sort']);
      const sortOrder = sortRaw && !Number.isNaN(Number(sortRaw)) ? Number(sortRaw) : i;

      if (!tower || !floor || !name) {
        errors.push(`Row ${i + 2}: Tower, Floor, and Name are required`);
        continue;
      }
      if (!['unit', 'lobby', 'area'].includes(type)) {
        if (type === 'shop' || type === 'flat' || type === 'apartment') type = 'unit';
        else type = 'unit';
      }

      try {
        let buildingId = buildingCache.get(tower.toLowerCase());
        if (!buildingId) {
          const b = await prisma.snagLocation.create({
            data: {
              projectId: req.params.projectId,
              organizationId: orgId,
              name: tower,
              type: 'building',
              sortOrder: 0,
            },
          });
          buildingId = b.id;
          buildingCache.set(tower.toLowerCase(), buildingId);
          created++;
        }

        const floorKey = `${buildingId}::${floor.toLowerCase()}`;
        let floorId = floorCache.get(floorKey);
        if (!floorId) {
          const f = await prisma.snagLocation.create({
            data: {
              projectId: req.params.projectId,
              organizationId: orgId,
              name: floor,
              type: 'floor',
              parentId: buildingId,
              sortOrder: 0,
            },
          });
          floorId = f.id;
          floorCache.set(floorKey, floorId);
          created++;
        }

        const siblings = await prisma.snagLocation.findMany({
          where: { projectId: req.params.projectId, parentId: floorId, type },
        });
        if (siblings.some((s) => s.name.toLowerCase() === name.toLowerCase())) {
          skipped++;
          continue;
        }
        await prisma.snagLocation.create({
          data: {
            projectId: req.params.projectId,
            organizationId: orgId,
            name,
            type,
            parentId: floorId,
            sortOrder,
          },
        });
        created++;
      } catch (e: any) {
        errors.push(`Row ${i + 2}: ${e?.message || 'failed'}`);
      }
    }

    res.json({ created, skipped, errors: errors.slice(0, 30), errorCount: errors.length });
  } catch (error: any) {
    console.error('importSnagLocations', error);
    res.status(500).json({ error: 'Failed to import locations', details: error.message });
  }
};

/** Delete snag row — creator or admin. Completes linked track tasks. */
export const deleteSnagItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const item = await prisma.snagItem.findUnique({ where: { id: req.params.id } });
    if (!item) {
      res.status(404).json({ error: 'Snag not found' });
      return;
    }
    const access = await assertProjectAccess(req, item.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }
    const can = isAdmin(req) || item.createdById === req.user!.userId;
    if (!can) {
      res.status(403).json({ error: 'Only creator or admin can delete' });
      return;
    }

    await completeSnagTask(item.denageTaskId);
    await completeSnagTask(item.verifyTaskId);

    await prisma.snagItem.delete({ where: { id: item.id } });
    res.json({ ok: true, id: item.id });
  } catch (error: any) {
    console.error('deleteSnagItem', error);
    res.status(500).json({ error: 'Failed to delete snag' });
  }
};
