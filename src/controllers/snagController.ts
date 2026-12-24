import { Response } from 'express';
import ExcelJS from 'exceljs';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';
import { buildOrganizationFilter, verifyOrganizationAccess } from '../utils/organizationFilter';
import { createNotification, NotificationTypes, notifyTaskAssigned } from '../services/notificationService';
import { getSnagImportJob, startSnagImportJob } from '../services/snagImportJobs';
import { moduleReadCache, SHORT_TTL_MS, snagProjectCacheKey, TAB_NS } from '../information/cache/tabCache';
import {
  LocationIndex,
  SNAG_LOCATION_TYPES,
  importGridSnags,
  importParsedLocations,
  isStandardSnagSheet,
  loadGoogleSheetWorkbook,
  loadXlsxWorkbook,
  normalizeEntityType,
  parseGridSheet,
  parseLocationWorkbook,
} from '../services/snagLocationImport';
import {
  buildSnagListWorkbook,
  importSnagListRows,
  missingSnagListColumns,
  parseSnagListSheet,
  SnagListRow,
} from '../services/snagListImport';
import { addWorkfront, listWorkfronts, matchWorkfront, removeWorkfront, updateWorkfront } from '../services/snagWorkfronts';

function allowedLocationTypes(projectId: string): string[] {
  return [...SNAG_LOCATION_TYPES, ...listWorkfronts(projectId).map((w) => w.key)];
}
import { readSnagItemMeta } from '../services/snagItemMeta';
import { isProjectManager, listProjectManagers, projectsManagedBy, setProjectManagers } from '../services/snagProjectManagers';
import { getSnagLevelNames, saveSnagLevelNames, snagTrade } from '../services/snagLevelNames';
import { uploadBufferToCloudinary } from '../utils/cloudinary';

const userBrief = { id: true, name: true, email: true } as const;

/**
 * Snag workflow (assign / denage / verify / status) runs on SnagItem alone. Mirroring each step
 * into a Task is off unless SNAG_TASKS_ENABLED=true; assignees get a notification linking to the snag.
 */
const SNAG_TASKS_ENABLED = process.env.SNAG_TASKS_ENABLED === 'true';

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
}): Promise<{ id: string | null; assigneeId: string; creatorId: string }> {
  if (!SNAG_TASKS_ENABLED) {
    try {
      await createNotification({
        userId: args.assigneeId,
        type: NotificationTypes.TASK_ASSIGNED,
        title: args.title,
        message: 'A snag needs your action',
        link: `/pcs/snag/items/${args.snagId}`,
        metadata: { snagId: args.snagId, projectId: args.projectId, assignedBy: args.creatorId },
      });
    } catch (e) {
      console.warn('snag notify failed', args.snagId, e);
    }
    return { id: null, assigneeId: args.assigneeId, creatorId: args.creatorId };
  }

  const task = await prisma.task.create({
    data: {
      title: args.title,
      description: `${args.description}\n\nOpen Snagger: /pcs/snag/items/${args.snagId}\nSnag ID: ${args.snagId}`,
      creatorId: args.creatorId,
      assigneeId: args.assigneeId,
      assigneeType: 'user',
      organizationId: args.organizationId ?? undefined,
      projectId: args.projectId,
      source: 'snag',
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

/** Org admins, plus users an admin made "Snag project manager" of this project. */
function canManage(req: AuthRequest, projectId: string): boolean {
  return isAdmin(req) || isProjectManager(projectId, req.user?.userId);
}

function denyUnlessManager(req: AuthRequest, res: Response): boolean {
  if (canManage(req, req.params.projectId)) return false;
  res.status(403).json({ error: 'Admin or snag project manager only' });
  return true;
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
  if (!membership?.enrolled && !isProjectManager(projectId, req.user!.userId)) {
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
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });

    // Relation `_count` runs a $lookup over whole collections on Mongo; groupBy uses the projectId indexes.
    const projectIds = configs.map((c) => c.projectId);
    const [itemCounts, locationCounts, memberCounts] = projectIds.length
      ? await Promise.all([
          prisma.snagItem.groupBy({ by: ['projectId'], where: { projectId: { in: projectIds } }, _count: { _all: true } }),
          prisma.snagLocation.groupBy({ by: ['projectId'], where: { projectId: { in: projectIds } }, _count: { _all: true } }),
          prisma.snagProjectMember.groupBy({ by: ['projectId'], where: { projectId: { in: projectIds } }, _count: { _all: true } }),
        ])
      : [[], [], []];
    const countMap = (rows: { projectId: string; _count: { _all: number } }[]) =>
      new Map(rows.map((r) => [r.projectId, r._count._all]));
    const items = countMap(itemCounts);
    const locs = countMap(locationCounts);
    const mems = countMap(memberCounts);
    for (const c of configs as any[]) {
      c.project._count = {
        snagItems: items.get(c.projectId) ?? 0,
        snagLocations: locs.get(c.projectId) ?? 0,
        snagMembers: mems.get(c.projectId) ?? 0,
      };
    }

    if (isAdmin(req)) {
      res.json(configs.map((c) => ({ ...c.project, snagEnabled: true, configId: c.id })));
      return;
    }

    const my = await prisma.snagProjectMember.findMany({
      where: { userId: req.user!.userId, enrolled: true },
      select: { projectId: true, isSnagger: true, isDenager: true, isCustomer: true, isLevel2: true },
    });
    const allowed = new Map(my.map((m) => [m.projectId, m]));
    const managed = new Set(projectsManagedBy(req.user!.userId));
    res.json(
      configs
        .filter((c) => (allowed.has(c.projectId) || managed.has(c.projectId)) && !c.project.isArchived)
        .map((c) => ({
          ...c.project,
          snagEnabled: true,
          configId: c.id,
          myRoles: allowed.get(c.projectId),
          isManager: managed.has(c.projectId),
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

const SNAG_LIST_INCLUDE = {
  location: { select: { id: true, name: true, type: true, parentId: true } },
  createdBy: { select: userBrief },
  denager: { select: userBrief },
  approver: { select: userBrief },
} as const;

/** `_count` per snag via indexed groupBy on snagId (a relation `_count` is a $lookup per row on Mongo). */
async function withSnagCounts<T extends { id: string }>(rows: T[]) {
  const ids = rows.map((r) => r.id);
  const [iterations, attachments, decisions] = ids.length
    ? await Promise.all([
        prisma.snagIteration.groupBy({ by: ['snagId'], where: { snagId: { in: ids } }, _count: { _all: true } }),
        prisma.snagAttachment.groupBy({ by: ['snagId'], where: { snagId: { in: ids } }, _count: { _all: true } }),
        prisma.snagDecision.groupBy({ by: ['snagId'], where: { snagId: { in: ids } }, _count: { _all: true } }),
      ])
    : [[], [], []];
  const toMap = (list: { snagId: string; _count: { _all: number } }[]) =>
    new Map(list.map((g) => [g.snagId, g._count._all]));
  const it = toMap(iterations);
  const at = toMap(attachments);
  const de = toMap(decisions);
  return rows.map((r) => ({
    ...r,
    _count: { iterations: it.get(r.id) ?? 0, attachments: at.get(r.id) ?? 0, decisions: de.get(r.id) ?? 0 },
  }));
}

function withSnagMeta<T extends { id: string }>(rows: T[], itemMeta: ReturnType<typeof readSnagItemMeta>) {
  return rows.map((item) => {
    const m = itemMeta[item.id];
    return {
      ...item,
      dueDate: m?.dueDate || null,
      subUnit: m?.subUnit || null,
      subCategory: m?.subCategory || null,
      categoryLabel: m?.categoryLabel || null,
      remark: m?.remark || null,
    };
  });
}

/** Full snag rows for a batch of units: GET /projects/:projectId/items?locationIds=a,b,c */
export const listSnagItemsForLocations = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const access = await assertProjectAccess(req, req.params.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }
    const locationIds = String(req.query.locationIds || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 500);
    if (!locationIds.length) {
      res.json({ items: [] });
      return;
    }
    const rows = await prisma.snagItem.findMany({
      where: { projectId: req.params.projectId, locationId: { in: locationIds } },
      include: SNAG_LIST_INCLUDE,
      orderBy: { updatedAt: 'desc' },
    });
    res.json({ items: withSnagMeta(await withSnagCounts(rows), readSnagItemMeta()) });
  } catch (error: any) {
    console.error('listSnagItemsForLocations', error);
    res.status(500).json({ error: 'Failed to load snags' });
  }
};

/**
 * `?lite=1` returns counts only (board + dashboard) without snag rows, so a project with
 * thousands of snags paints at once; the page then fetches rows per unit batch.
 */
export const getSnagProject = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const access = await assertProjectAccess(req, req.params.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }
    const projectId = req.params.projectId;
    const lite = String(req.query.lite || '') === '1';
    const data = lite
      ? await moduleReadCache.getOrLoad(
          snagProjectCacheKey(projectId),
          () => buildSnagProjectData(projectId, true),
          { route: 'snag-project', orgId: req.user!.organizationId },
          SHORT_TTL_MS,
        )
      : await buildSnagProjectData(projectId, false);

    if (!data) {
      res.status(404).json({ error: 'Snag not enabled on this project' });
      return;
    }

    res.json({
      ...data,
      project: access.project,
      myMembership: access.membership,
      canManage: canManage(req, projectId),
      itemsLite: lite,
      levelNames: getSnagLevelNames(projectId),
      workfronts: listWorkfronts(projectId),
    });
  } catch (error: any) {
    console.error('getSnagProject', error);
    res.status(500).json({ error: 'Failed to load snag project' });
  }
};

/** Project-wide part of the Snagger payload (same for every viewer), or null when snag is off. */
async function buildSnagProjectData(projectId: string, lite: boolean) {
    const [config, members, locations, rawItems, unitProgressRows, levelPools] = await Promise.all([
      prisma.snagProjectConfig.findUnique({ where: { projectId: projectId } }),
      prisma.snagProjectMember.findMany({
        where: { projectId: projectId },
        include: { user: { select: userBrief } },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.snagLocation.findMany({
        where: { projectId: projectId },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      lite
        ? prisma.snagItem.findMany({
            where: { projectId: projectId },
            select: { id: true, locationId: true, status: true, category: true },
          })
        : prisma.snagItem
            .findMany({
              where: { projectId: projectId },
              include: SNAG_LIST_INCLUDE,
              orderBy: { updatedAt: 'desc' },
            })
            .then(withSnagCounts),
      prisma.snagUnitProgress.findMany({
        where: { projectId: projectId },
      }),
      prisma.snagLevelPool.findMany({
        where: { projectId: projectId },
        include: { user: { select: userBrief } },
        orderBy: [{ unitLevel: 'asc' }, { role: 'asc' }],
      }),
    ]);

    if (!config?.enabled) return null;

    const itemMeta = readSnagItemMeta();
    const todayYmd = new Date().toISOString().slice(0, 10);
    const isOpenItem = (status: string) => status !== 'closed' && status !== 'rejected';
    const items = withSnagMeta(rawItems as { id: string; locationId: string; status: string; category: string }[], itemMeta);
    const isOverdueItem = (item: (typeof items)[number]) =>
      isOpenItem(item.status) && !!item.dueDate && item.dueDate < todayYmd;

    const denagers = members.filter((m) => m.enrolled && m.isDenager);
    const unitProgress: Record<string, ReturnType<typeof unitLevelAvailability>> = {};
    const progressByLocation = new Map(unitProgressRows.map((p) => [p.locationId, p]));
    for (const loc of locations) {
      unitProgress[loc.id] = unitLevelAvailability(progressByLocation.get(loc.id) || null);
    }

    // Unit board: units/areas with status color for UI
    const unitLike = locations.filter((l) => l.type !== 'building' && l.type !== 'floor');
    const locationById = new Map(locations.map((l) => [l.id, l]));
    const itemsByLocation = new Map<string, typeof items>();
    for (const item of items) {
      const list = itemsByLocation.get(item.locationId) || [];
      list.push(item);
      itemsByLocation.set(item.locationId, list);
    }
    const unitBoard = unitLike.map((loc) => {
      const prog = unitProgress[loc.id];
      const locItems = itemsByLocation.get(loc.id) || [];
      const open = locItems.filter((i) => i.status !== 'closed' && i.status !== 'rejected');
      const parentLoc = loc.parentId ? locationById.get(loc.parentId) : undefined;
      const towerLoc =
        parentLoc?.type === 'building'
          ? parentLoc
          : parentLoc?.parentId
            ? locationById.get(parentLoc.parentId)
            : undefined;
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
      return {
        id: loc.id,
        name: loc.name,
        type: loc.type,
        sortOrder: loc.sortOrder,
        parentId: loc.parentId,
        parentName: parentLoc?.name || null,
        parentType: parentLoc?.type || null,
        towerId: towerLoc?.type === 'building' ? towerLoc.id : null,
        towerName: towerLoc?.type === 'building' ? towerLoc.name : null,
        floorName: parentLoc?.type === 'floor' ? parentLoc.name : null,
        statusColor,
        openCount: open.length,
        openCivil: open.filter((i) => snagTrade(i.category) === 'civil').length,
        openMep: open.filter((i) => snagTrade(i.category) === 'mep').length,
        overdueCount: open.filter(isOverdueItem).length,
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
      overdue: items.filter(isOverdueItem).length,
    };

    const managerIds = listProjectManagers(projectId);
    const managers = managerIds.length
      ? await prisma.user.findMany({ where: { id: { in: managerIds } }, select: userBrief })
      : [];

    return {
      config,
      managers,
      members,
      denagers,
      locations,
      items: lite ? [] : items,
      unitProgress,
      unitBoard,
      levelPools,
      poolsByLevel,
      dashboard,
    };
}

/** Admin picks the users who may set up this snag project. Body: { userIds: string[] } */
export const updateSnagProjectManagers = async (req: AuthRequest, res: Response): Promise<void> => {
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
    const requested: string[] = Array.isArray(req.body?.userIds) ? req.body.userIds.map(String) : [];
    const valid = requested.length
      ? await prisma.user.findMany({
          where: { id: { in: requested }, ...(access.project.organizationId ? { organizationId: access.project.organizationId } : {}) },
          select: userBrief,
        })
      : [];
    setProjectManagers(req.params.projectId, valid.map((u) => u.id));
    res.json({ managers: valid });
  } catch (error: any) {
    console.error('updateSnagProjectManagers', error);
    res.status(500).json({ error: 'Failed to save project managers' });
  }
};

/** Replace level-wise people pools for a project (admin). Body: { pools: [{ unitLevel, role, userId }] } */
export const upsertSnagLevelPools = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (denyUnlessManager(req, res)) return;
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
    if (denyUnlessManager(req, res)) return;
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
    if (denyUnlessManager(req, res)) return;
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
    if (denyUnlessManager(req, res)) return;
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
    if (!allowedLocationTypes(req.params.projectId).includes(type)) {
      res.status(400).json({ error: 'Pick a workfront, tower or floor as the type' });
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

/** Geotag sent alongside a photoUrl: `{ latitude, longitude, accuracy?, capturedAt? }`. */
function parsePhotoGeo(raw: unknown): {
  latitude?: number;
  longitude?: number;
  geoAccuracy?: number;
  capturedAt?: Date;
} {
  if (!raw || typeof raw !== 'object') return {};
  const g = raw as Record<string, unknown>;
  const lat = Number(g.latitude);
  const lng = Number(g.longitude);
  const out: { latitude?: number; longitude?: number; geoAccuracy?: number; capturedAt?: Date } = {};
  if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
    out.latitude = lat;
    out.longitude = lng;
    const acc = Number(g.accuracy);
    if (Number.isFinite(acc) && acc >= 0) out.geoAccuracy = acc;
  }
  if (g.capturedAt) {
    const d = new Date(String(g.capturedAt));
    if (!Number.isNaN(d.getTime())) out.capturedAt = d;
  }
  return out;
}

const SNAG_CLOUD_FOLDER = 'Snagger';

/** Snag photos must be cloud links from `/snag/photos`, never server-local paths. */
const isCloudPhotoUrl = (v: unknown): v is string => typeof v === 'string' && /^https:\/\//i.test(v.trim());

/** Snag defect / denage photo → Cloudinary `Snagger/` folder. Returns the secure URL to pass as `photoUrl`. */
export const uploadSnagPhoto = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.file) {
      res.status(400).json({ error: 'No photo uploaded' });
      return;
    }
    const uploaded = await uploadBufferToCloudinary(
      req.file.buffer,
      req.file.originalname || `snag_${Date.now()}.jpg`,
      req.file.mimetype || 'image/jpeg',
      SNAG_CLOUD_FOLDER,
    );
    res.status(201).json({ url: uploaded.secure_url, publicId: uploaded.public_id });
  } catch (error: any) {
    console.error('uploadSnagPhoto', error);
    res.status(500).json({ error: error?.message || 'Failed to upload photo' });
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
      photoGeo,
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
    if (!isCloudPhotoUrl(photoUrl)) {
      res.status(400).json({ error: 'Photo must be uploaded to cloud storage first' });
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
              ...parsePhotoGeo(photoGeo),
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
    const needsNewTask = denagerId !== item.denagerId || (SNAG_TASKS_ENABLED && !item.denageTaskId);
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

    const { remarks, photoUrl, photoGeo } = req.body || {};
    if (!photoUrl || typeof photoUrl !== 'string') {
      res.status(400).json({ error: 'Photo is mandatory for denage' });
      return;
    }
    if (!isCloudPhotoUrl(photoUrl)) {
      res.status(400).json({ error: 'Photo must be uploaded to cloud storage first' });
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
              ...parsePhotoGeo(photoGeo),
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

/** Remove the denage / verify tasks of deleted snags, with their subtasks, comments … and notifications. */
async function deleteSnagTasks(snags: { denageTaskId?: string | null; verifyTaskId?: string | null }[]) {
  const ids = [...new Set(snags.flatMap((s) => [s.denageTaskId, s.verifyTaskId]).filter((id): id is string => !!id))];
  for (let i = 0; i < ids.length; i += 500) {
    const taskIds = ids.slice(i, i + 500);
    try {
      const subtaskIds = (await prisma.subtask.findMany({ where: { parentTaskId: { in: taskIds } }, select: { id: true } })).map((s) => s.id);
      if (subtaskIds.length) {
        await prisma.subtaskDependency.deleteMany({ where: { OR: [{ subtaskId: { in: subtaskIds } }, { dependsOnId: { in: subtaskIds } }] } });
        await prisma.subtaskChecklistItem.deleteMany({ where: { subtaskId: { in: subtaskIds } } });
        await prisma.subtaskAttachment.deleteMany({ where: { subtaskId: { in: subtaskIds } } });
        await prisma.subtaskActivity.deleteMany({ where: { subtaskId: { in: subtaskIds } } });
        await prisma.subtaskComment.deleteMany({ where: { subtaskId: { in: subtaskIds } } });
        await prisma.subtaskBaselineHistory.deleteMany({ where: { subtaskId: { in: subtaskIds } } });
        await prisma.subtask.deleteMany({ where: { id: { in: subtaskIds } } });
      }
      const byTask = { taskId: { in: taskIds } };
      await prisma.taskNode.deleteMany({ where: byTask });
      await prisma.taskApprover.deleteMany({ where: byTask });
      await prisma.comment.deleteMany({ where: byTask });
      await prisma.attachment.deleteMany({ where: byTask });
      await prisma.checklistItem.deleteMany({ where: byTask });
      await prisma.taskActivity.deleteMany({ where: byTask });
      await prisma.reminderAcknowledgment.deleteMany({ where: byTask });
      await prisma.dueDateChangeRequest.deleteMany({ where: byTask });
      await prisma.task.updateMany({ where: { parentTaskId: { in: taskIds } }, data: { parentTaskId: null } });
      await prisma.task.deleteMany({ where: { id: { in: taskIds } } });
      await prisma.notification.deleteMany({ where: { link: { in: taskIds.map((id) => `/tasks/${id}`) } } });
      moduleReadCache.deleteByPrefix(`${TAB_NS.notifUnread}:`);
    } catch (e) {
      console.warn('deleteSnagTasks', e);
    }
  }
  return ids.length;
}

/** The import's "Snags assigned" summary has no task link; drop it once the project has no snags left. */
async function clearImportNoticesIfEmpty(projectId: string) {
  try {
    if (await prisma.snagItem.count({ where: { projectId } })) return;
    await prisma.notification.deleteMany({ where: { title: 'Snags assigned', link: `/pcs/projects/${projectId}/snag` } });
  } catch (e) {
    console.warn('clearImportNoticesIfEmpty', e);
  }
}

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

/** Excel template: one sheet per entity kind (Units, Lobbies, Refuge areas …) */
export const downloadSnagLocationTemplate = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    if (denyUnlessManager(req, res)) return;
    const workbook = await buildSnagListWorkbook(req.params.projectId, { includeSnags: false });
    const buf = await workbook.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="snag_list_template.xlsx"');
    res.send(Buffer.from(buf as ArrayBuffer));
  } catch (error: any) {
    console.error('downloadSnagLocationTemplate', error);
    res.status(500).json({ error: 'Failed to download template' });
  }
};

/** Export every snag in the standard upload format (+ Workfronts sheet). */
export const exportSnagList = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const access = await assertProjectAccess(req, req.params.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }
    const workbook = await buildSnagListWorkbook(req.params.projectId, { includeSnags: true });
    const buf = await workbook.xlsx.writeBuffer();
    const safeName = String(access.project.name || 'project').replace(/[^\w-]+/g, '_').slice(0, 40);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="snag_list_${safeName}.xlsx"`);
    res.send(Buffer.from(buf as ArrayBuffer));
  } catch (error: any) {
    console.error('exportSnagList', error);
    res.status(500).json({ error: 'Failed to export snags' });
  }
};

/** Rename / retype / move a workfront (or tower / floor). */
export const updateSnagLocation = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (denyUnlessManager(req, res)) return;
    const access = await assertProjectAccess(req, req.params.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }
    const loc = await prisma.snagLocation.findFirst({ where: { id: req.params.id, projectId: req.params.projectId } });
    if (!loc) {
      res.status(404).json({ error: 'Workfront not found' });
      return;
    }
    const { name, type, parentId, sortOrder } = req.body || {};
    const data: Record<string, unknown> = {};
    if (name !== undefined) {
      const trimmed = String(name).trim();
      if (!trimmed) {
        res.status(400).json({ error: 'Name is required' });
        return;
      }
      data.name = trimmed;
    }
    if (type !== undefined) {
      const projectWorkfronts = listWorkfronts(req.params.projectId);
      const resolved = allowedLocationTypes(req.params.projectId).includes(type)
        ? type
        : matchWorkfront(projectWorkfronts, String(type))?.key || normalizeEntityType(type);
      if (!resolved) {
        res.status(400).json({ error: 'Pick a workfront, tower or floor as the type' });
        return;
      }
      data.type = resolved;
    }
    if (parentId !== undefined) {
      if (parentId) {
        if (parentId === loc.id) {
          res.status(400).json({ error: 'A workfront cannot be its own parent' });
          return;
        }
        const parent = await prisma.snagLocation.findFirst({ where: { id: parentId, projectId: req.params.projectId } });
        if (!parent || (parent.type !== 'building' && parent.type !== 'floor')) {
          res.status(400).json({ error: 'Parent must be a tower or floor of this project' });
          return;
        }
        if (parent.parentId === loc.id) {
          res.status(400).json({ error: 'Cannot move a tower under its own floor' });
          return;
        }
      }
      data.parentId = parentId || null;
    }
    if (typeof sortOrder === 'number') data.sortOrder = sortOrder;
    const updated = await prisma.snagLocation.update({ where: { id: loc.id }, data });
    res.json(updated);
  } catch (error: any) {
    console.error('updateSnagLocation', error);
    res.status(500).json({ error: 'Failed to update workfront' });
  }
};

/** Remove a workfront. Blocked when it has children; snags need `force=true`. */
export const deleteSnagLocation = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (denyUnlessManager(req, res)) return;
    const access = await assertProjectAccess(req, req.params.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }
    const loc = await prisma.snagLocation.findFirst({ where: { id: req.params.id, projectId: req.params.projectId } });
    if (!loc) {
      res.status(404).json({ error: 'Workfront not found' });
      return;
    }
    const children = await prisma.snagLocation.count({ where: { parentId: loc.id } });
    if (children) {
      res.status(409).json({ error: `Remove the ${children} workfront(s) under "${loc.name}" first`, children });
      return;
    }
    const snags = await prisma.snagItem.findMany({
      where: { locationId: loc.id },
      select: { id: true, denageTaskId: true, verifyTaskId: true },
    });
    const force = String(req.query.force ?? req.body?.force ?? '') === 'true';
    if (snags.length && !force) {
      res.status(409).json({ error: `"${loc.name}" has ${snags.length} snag(s). Delete them too?`, snags: snags.length, needsForce: true });
      return;
    }
    await deleteSnagTasks(snags);
    if (snags.length) await prisma.snagItem.deleteMany({ where: { id: { in: snags.map((s) => s.id) } } });
    await prisma.snagUnitProgress.deleteMany({ where: { locationId: loc.id } });
    await prisma.snagLocation.delete({ where: { id: loc.id } });
    if (snags.length) await clearImportNoticesIfEmpty(req.params.projectId);
    res.json({ ok: true, id: loc.id, deletedSnags: snags.length });
  } catch (error: any) {
    console.error('deleteSnagLocation', error);
    res.status(500).json({ error: 'Failed to delete workfront' });
  }
};

/** Delete many locations at once. Body: { ids: string[], force?: boolean }. Children are removed before parents. */
export const bulkDeleteSnagLocations = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (denyUnlessManager(req, res)) return;
    const access = await assertProjectAccess(req, req.params.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }
    const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    if (!ids.length) {
      res.status(400).json({ error: 'Nothing selected' });
      return;
    }
    const all = await prisma.snagLocation.findMany({
      where: { projectId: req.params.projectId },
      select: { id: true, name: true, parentId: true },
    });
    const selected = new Set(ids.filter((id) => all.some((l) => l.id === id)));
    const blocked = all.filter((l) => l.parentId && selected.has(l.parentId) && !selected.has(l.id));
    if (blocked.length) {
      res.status(409).json({
        error: `Select what is inside first: ${blocked.slice(0, 5).map((l) => l.name).join(', ')}${blocked.length > 5 ? '…' : ''}`,
      });
      return;
    }
    const snags = await prisma.snagItem.findMany({
      where: { locationId: { in: [...selected] } },
      select: { id: true, denageTaskId: true, verifyTaskId: true },
    });
    if (snags.length && req.body?.force !== true) {
      res.status(409).json({ error: `The selected locations have ${snags.length} snag(s). Delete them too?`, snags: snags.length, needsForce: true });
      return;
    }
    await deleteSnagTasks(snags);
    if (snags.length) await prisma.snagItem.deleteMany({ where: { id: { in: snags.map((s) => s.id) } } });
    await prisma.snagUnitProgress.deleteMany({ where: { locationId: { in: [...selected] } } });

    const depth = (id: string): number => {
      let d = 0;
      let cur = all.find((l) => l.id === id);
      while (cur?.parentId && d < 10) {
        d += 1;
        cur = all.find((l) => l.id === cur!.parentId);
      }
      return d;
    };
    const ordered = [...selected].sort((a, b) => depth(b) - depth(a));
    for (const id of ordered) await prisma.snagLocation.delete({ where: { id } });
    if (snags.length) await clearImportNoticesIfEmpty(req.params.projectId);
    res.json({ ok: true, deleted: ordered.length, deletedSnags: snags.length });
  } catch (error: any) {
    console.error('bulkDeleteSnagLocations', error);
    res.status(500).json({ error: 'Failed to delete locations' });
  }
};

class ImportInputError extends Error {}

type SnagImportInput = {
  projectId: string;
  userId: string;
  organizationId: string | undefined;
  fileBuffer?: Buffer;
  sheetUrl: string;
  dryRun: boolean;
  defaultTower?: string;
  unitLevel: number;
  includeDone: boolean;
  createLocations: boolean;
};

type ImportProgress = (progress: { phase: string; done?: number; total?: number }) => void;

async function runSnagImport(input: SnagImportInput, update: ImportProgress) {
  const { projectId, organizationId: orgId, dryRun, defaultTower, unitLevel } = input;
  update({ phase: 'Reading file' });
  let workbook: ExcelJS.Workbook;
  if (input.fileBuffer) {
    try {
      workbook = await loadXlsxWorkbook(input.fileBuffer);
    } catch (e: any) {
      throw new ImportInputError(e?.message || 'Could not read the Excel file');
    }
  } else if (input.sheetUrl) {
    try {
      workbook = await loadGoogleSheetWorkbook(input.sheetUrl);
    } catch (e: any) {
      throw new ImportInputError(e?.message || 'Could not read the Google Sheet');
    }
  } else {
    throw new ImportInputError('Upload an Excel .xlsx file or paste a Google Sheet link');
  }

  update({ phase: 'Parsing sheets' });
  const parsed = parseLocationWorkbook(workbook, { defaultTower });
  const grids = workbook.worksheets
    .map((sheet) => parseGridSheet(sheet, { defaultTower }))
    .filter((g): g is NonNullable<typeof g> => !!g);
  const projectWorkfronts = listWorkfronts(projectId);
  for (const grid of grids) {
    const wf = matchWorkfront(projectWorkfronts, grid.sheet);
    if (wf) grid.type = wf.key;
  }
  const listSheets: { sheet: string; rows: number; missingColumns: string[] }[] = [];
  const listRows: SnagListRow[] = [];
  for (const sheet of workbook.worksheets) {
    if (!isStandardSnagSheet(sheet)) continue;
    const rows = parseSnagListSheet(sheet) || [];
    listSheets.push({ sheet: sheet.name, rows: rows.length, missingColumns: missingSnagListColumns(sheet) });
    listRows.push(...rows);
  }
  if (!parsed.rows.length && !grids.length && !listRows.length) {
    throw new ImportInputError(
      'No rows found. Use the standard snag list (Snag point, Workfront …), a workfront list (Tower, Floor, Name) or a floor-wise checklist grid.',
    );
  }
  update({ phase: 'Parsing sheets', done: 0, total: listRows.length });

  const index = await LocationIndex.load(projectId, orgId, dryRun);
  if (parsed.rows.length) update({ phase: 'Adding locations' });
  await importParsedLocations(index, parsed.rows);
  if (grids.length) update({ phase: 'Reading checklist grids' });
  const snags = grids.length
    ? await importGridSnags({
        index,
        sheets: grids,
        projectId,
        organizationId: orgId,
        createdById: input.userId,
        unitLevel,
        includeDone: input.includeDone,
        dryRun,
        onCloseExisting: async (item) => {
          await completeSnagTask(item.denageTaskId);
          await completeSnagTask(item.verifyTaskId);
        },
      })
    : null;
  const snagList = listRows.length
    ? await importSnagListRows({
        rows: listRows,
        index,
        projectId,
        organizationId: orgId,
        createdById: input.userId,
        unitLevel,
        createMissingLocations: input.createLocations,
        defaultTower,
        dryRun,
        buildDenageTask: ({ taskId, snagId, title, vendorName, denagerId }) => !SNAG_TASKS_ENABLED ? null : ({
          id: taskId,
          title: `Denage: L${unitLevel}: ${title}`,
          description: `Snag imported from the snag list sheet.${vendorName ? `\nVendor: ${vendorName}` : ''}\n\nOpen Snagger: /pcs/snag/items/${snagId}\nSnag ID: ${snagId}`,
          creatorId: input.userId,
          assigneeId: denagerId,
          assigneeType: 'user',
          organizationId: orgId,
          projectId,
          source: 'snag',
          approvalType: 'none',
          status: 'open',
        }),
        notifyAssignees: async (counts) => {
          for (const [userId, count] of counts) {
            try {
              await createNotification({
                userId,
                type: NotificationTypes.TASK_ASSIGNED,
                title: 'Snags assigned',
                message: `${count} snag${count === 1 ? '' : 's'} assigned to you for denage from an uploaded snag list`,
                link: `/pcs/projects/${projectId}/snag`,
                metadata: { projectId, assignedBy: input.userId, count },
              });
            } catch (e) {
              console.warn('snag import notify failed', userId, e);
            }
          }
        },
        completeTasks: async (item) => {
          await completeSnagTask(item.denageTaskId);
          await completeSnagTask(item.verifyTaskId);
        },
        onProgress: ({ phase, done, total }) => update({ phase, done, total }),
      })
    : null;

  update({ phase: 'Finishing' });
  return {
    dryRun,
    created: index.created,
    skipped: index.skipped,
    createdByType: index.createdByType,
    snags,
    snagList: snagList ? { ...snagList, sheets: listSheets } : null,
    grids: grids.map((g) => {
      let pending = 0;
      let done = 0;
      const overdueBefore = new Date().toISOString().slice(0, 10);
      let overdue = 0;
      for (const point of g.points) {
        for (const cell of point.cells.values()) {
          if (cell.kind === 'done') done += 1;
          else {
            pending += 1;
            if (cell.kind === 'due' && cell.dueDate < overdueBefore) overdue += 1;
          }
        }
      }
      return {
        sheet: g.sheet,
        tower: g.tower,
        type: g.type,
        headerRow: g.headerRow,
        floors: [...new Set(g.entities.map((e) => e.floor || 'Tower level'))],
        entities: g.entities.length,
        points: g.points.length,
        pending,
        done,
        overdue,
        samplePoints: g.points.slice(0, 5).map((p) => ({ title: p.title, contractor: p.contractor })),
        sampleEntities: g.entities.slice(0, 8).map((e) => `${e.floor ? `F${e.floor} · ` : ''}${e.name}`),
      };
    }),
    rows: parsed.rows.length,
    inferredFloors: parsed.rows.filter((r) => r.floorInferred).length,
    sheets: parsed.sheets,
    sample: parsed.rows.slice(0, 12),
    errors: parsed.errors.slice(0, 30),
    errorCount: parsed.errors.length,
  };
}

/**
 * Import towers → floors → units / snags from an uploaded workbook or a Google Sheet link.
 * `dryRun=true` returns a preview only. `async=true` runs in the background and returns a job id
 * to poll at GET /projects/:projectId/import-jobs/:jobId (needed for large sheets).
 */
export const importSnagLocations = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (denyUnlessManager(req, res)) return;
    const access = await assertProjectAccess(req, req.params.projectId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }
    const file = (req as any).file;
    const input: SnagImportInput = {
      projectId: req.params.projectId,
      userId: req.user!.userId,
      organizationId: access.project.organizationId ?? undefined,
      fileBuffer: file?.buffer,
      sheetUrl: String(req.body?.sheetUrl || '').trim(),
      dryRun: String(req.body?.dryRun ?? req.query.dryRun ?? '') === 'true',
      defaultTower: String(req.body?.defaultTower || '').trim() || undefined,
      unitLevel: [1, 2, 3, 4].includes(Number(req.body?.unitLevel)) ? Number(req.body.unitLevel) : 1,
      includeDone: String(req.body?.includeDone ?? 'true') !== 'false',
      createLocations: String(req.body?.createLocations ?? 'true') !== 'false',
    };
    if (!input.fileBuffer && !input.sheetUrl) {
      res.status(400).json({ error: 'Upload an Excel .xlsx file or paste a Google Sheet link' });
      return;
    }

    if (String(req.body?.async ?? req.query.async ?? '') === 'true') {
      const job = startSnagImportJob(
        { projectId: input.projectId, userId: input.userId, dryRun: input.dryRun },
        (update) =>
          runSnagImport(input, update).finally(() => moduleReadCache.delete(snagProjectCacheKey(input.projectId))),
      );
      res.status(202).json({ jobId: job.id });
      return;
    }

    try {
      res.json(await runSnagImport(input, () => undefined));
    } catch (e: any) {
      if (e instanceof ImportInputError) {
        res.status(400).json({ error: e.message });
        return;
      }
      throw e;
    }
  } catch (error: any) {
    console.error('importSnagLocations', error);
    res.status(500).json({ error: 'Failed to import locations', details: error.message });
  }
};

export const getSnagImportJobStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  const job = getSnagImportJob(req.params.jobId);
  if (!job || job.projectId !== req.params.projectId) {
    res.status(404).json({ error: 'Import not found (it may have finished more than an hour ago)' });
    return;
  }
  if (job.userId !== req.user!.userId && !canManage(req, job.projectId)) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }
  res.json({
    id: job.id,
    status: job.status,
    phase: job.phase,
    done: job.done,
    total: job.total,
    dryRun: job.dryRun,
    elapsedMs: (job.finishedAt || Date.now()) - job.startedAt,
    result: job.status === 'done' ? job.result : undefined,
    error: job.error,
  });
};

async function workfrontAccess(req: AuthRequest, res: Response, adminOnly: boolean): Promise<boolean> {
  if (adminOnly && denyUnlessManager(req, res)) return false;
  const access = await assertProjectAccess(req, req.params.projectId);
  if (!access.ok) {
    res.status(access.status).json({ error: access.error });
    return false;
  }
  return true;
}

async function workfrontsWithCounts(projectId: string) {
  const list = listWorkfronts(projectId);
  const grouped = await prisma.snagLocation.groupBy({ by: ['type'], where: { projectId }, _count: { _all: true } });
  const counts = new Map(grouped.map((g) => [g.type, g._count._all]));
  return list.map((w) => ({ ...w, locationCount: counts.get(w.key) || 0 }));
}

/** Project workfronts (Common lobby, Offices, Refuge floor, Podium …) — the values allowed in the sheet's Workfront column. */
export const listSnagWorkfronts = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await workfrontAccess(req, res, false))) return;
    res.json({ workfronts: await workfrontsWithCounts(req.params.projectId) });
  } catch (error: any) {
    console.error('listSnagWorkfronts', error);
    res.status(500).json({ error: 'Failed to load workfronts' });
  }
};

export const createSnagWorkfront = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await workfrontAccess(req, res, true))) return;
    const names = Array.isArray(req.body?.names) ? req.body.names : [req.body?.name];
    const created = [];
    for (const name of names) created.push(addWorkfront(req.params.projectId, { name, aliases: req.body?.aliases }));
    res.status(201).json({ created, workfronts: await workfrontsWithCounts(req.params.projectId) });
  } catch (error: any) {
    res.status(400).json({ error: error?.message || 'Failed to add workfront' });
  }
};

export const updateSnagWorkfront = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await workfrontAccess(req, res, true))) return;
    updateWorkfront(req.params.projectId, req.params.id, req.body || {});
    res.json({ workfronts: await workfrontsWithCounts(req.params.projectId) });
  } catch (error: any) {
    res.status(400).json({ error: error?.message || 'Failed to update workfront' });
  }
};

/** Remove a workfront. Blocked while locations still use it. */
export const deleteSnagWorkfront = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await workfrontAccess(req, res, true))) return;
    const wf = listWorkfronts(req.params.projectId).find((w) => w.id === req.params.id);
    if (!wf) {
      res.status(404).json({ error: 'Workfront not found' });
      return;
    }
    const inUse = await prisma.snagLocation.count({ where: { projectId: req.params.projectId, type: wf.key } });
    if (inUse) {
      res.status(409).json({ error: `"${wf.name}" is used by ${inUse} location(s). Move or remove them first.`, locations: inUse });
      return;
    }
    removeWorkfront(req.params.projectId, wf.id);
    res.json({ workfronts: await workfrontsWithCounts(req.params.projectId) });
  } catch (error: any) {
    console.error('deleteSnagWorkfront', error);
    res.status(500).json({ error: 'Failed to remove workfront' });
  }
};

/** Re-type every location of an older type (unit, lobby …) to this workfront. */
export const adoptSnagWorkfrontType = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await workfrontAccess(req, res, true))) return;
    const wf = listWorkfronts(req.params.projectId).find((w) => w.id === req.params.id);
    const from = String(req.body?.type || '');
    if (!wf) {
      res.status(404).json({ error: 'Workfront not found' });
      return;
    }
    if (!from || from === 'building' || from === 'floor' || from === wf.key) {
      res.status(400).json({ error: 'Pick a location type to link' });
      return;
    }
    const result = await prisma.snagLocation.updateMany({
      where: { projectId: req.params.projectId, type: from },
      data: { type: wf.key },
    });
    res.json({ moved: result.count, workfronts: await workfrontsWithCounts(req.params.projectId) });
  } catch (error: any) {
    console.error('adoptSnagWorkfrontType', error);
    res.status(500).json({ error: 'Failed to link locations' });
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
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Only an admin can delete snags' });
      return;
    }

    await deleteSnagTasks([item]);
    await prisma.snagItem.delete({ where: { id: item.id } });
    await clearImportNoticesIfEmpty(item.projectId);
    res.json({ ok: true, id: item.id });
  } catch (error: any) {
    console.error('deleteSnagItem', error);
    res.status(500).json({ error: 'Failed to delete snag' });
  }
};
