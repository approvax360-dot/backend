/**
 * Meetings & Decisions V2 — read-only view contracts.
 *
 * One business question per endpoint (Transformation Charter):
 *  - GET /api/meetings/home       "What needs me today, and what's coming?"
 *  - GET /api/meetings/calendar   "What does my time look like?"
 *  - GET /api/meetings            "Find a specific meeting / scan a filtered set."
 *  - GET /api/meetings/:id/workspace  "What is the state of this meeting and my next action?"
 *  - GET /api/meetings/:id/ics + /api/meetings/calendar.ics  ICS export (no OAuth).
 *
 * All write/workflow endpoints remain in documents routes — this module never mutates.
 */
import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import {
  buildMeetingBucketWhere,
  buildMeetingListWhere,
  meetingScopeWhere,
  type MeetingBucket,
} from '../utils/meetingListQuery';
import { OVERDUE_EXEMPT_STATUSES } from '../information/utils/overdueStatus';
import {
  buildCacheKey,
  fingerprintQuery,
  moduleReadCache,
  TAB_NS,
} from '../information/cache/tabCache';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const OPEN_ACTION_STATUSES = ['open', 'in_progress'];
const OVERDUE_EXEMPT_STATUS_SET = new Set(OVERDUE_EXEMPT_STATUSES);

/**
 * Action items are created from agenda items but the agenda item's own
 * `status` field is never written back to when the linked Task later moves
 * through in_progress/pending_approval/completed/rejected — so a completed
 * or approved task can still show as "open" (and therefore "overdue") here.
 * Always prefer the live linked-task status when one exists.
 */
const effectiveActionStatus = (
  agendaStatus: string,
  linkedTaskStatus?: string | null,
): string => linkedTaskStatus || agendaStatus;

/** True only when the item is genuinely unresolved and past its due date. */
const isActionOverdue = (
  agendaStatus: string,
  dueDate: Date | null | undefined,
  linkedTaskStatus?: string | null,
  now: number = Date.now(),
): boolean => {
  if (!dueDate) return false;
  const status = effectiveActionStatus(agendaStatus, linkedTaskStatus);
  if (OVERDUE_EXEMPT_STATUS_SET.has(status)) return false;
  return dueDate.getTime() < now;
};

// Scalar-only select: some legacy documents reference deleted projects/users, and
// selecting a required relation makes Prisma throw ("Field project is required to
// return data, got null"). Relations are batch-hydrated below instead (same
// defensive pattern as getMyInvitations in documentController).
const meetingLightSelect = {
  id: true,
  title: true,
  sequenceNumber: true,
  status: true,
  meetingPhase: true,
  meetingDate: true,
  meetingTime: true,
  meetingDuration: true,
  meetingLocation: true,
  meetingType: true,
  meetingPriority: true,
  recurrenceType: true,
  meetingSeriesId: true,
  parentMeetingId: true,
  nextMeetingDate: true,
  projectId: true,
  departmentId: true,
  createdById: true,
  chairUserId: true,
  updatedAt: true,
} as const;

interface LightRefs {
  projectId?: string | null;
  departmentId?: string | null;
  createdById?: string | null;
  chairUserId?: string | null;
}

/**
 * Attach project/department/createdBy/chair to scalar meeting rows.
 * Missing referenced records (deleted projects/users) resolve to null
 * instead of crashing the whole query.
 */
const hydrateMeetingRefs = async <T extends LightRefs>(
  rows: T[],
): Promise<Array<
  T & {
    project: { id: string; name: string; color: string | null } | null;
    department: { id: string; name: string } | null;
    createdBy: { id: string; name: string } | null;
    chair: { id: string; name: string } | null;
  }
>> => {
  const projectIds = [...new Set(rows.map((r) => r.projectId).filter(Boolean))] as string[];
  const departmentIds = [...new Set(rows.map((r) => r.departmentId).filter(Boolean))] as string[];
  const userIds = [
    ...new Set(rows.flatMap((r) => [r.createdById, r.chairUserId]).filter(Boolean)),
  ] as string[];

  const [projects, departments, users] = await Promise.all([
    projectIds.length > 0
      ? prisma.project.findMany({
          where: { id: { in: projectIds } },
          select: { id: true, name: true, color: true },
        })
      : [],
    departmentIds.length > 0
      ? prisma.department.findMany({
          where: { id: { in: departmentIds } },
          select: { id: true, name: true },
        })
      : [],
    userIds.length > 0
      ? prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true },
        })
      : [],
  ]);

  const projectById = new Map(projects.map((p) => [p.id, p]));
  const departmentById = new Map(departments.map((d) => [d.id, d]));
  const userById = new Map(users.map((u) => [u.id, u]));

  return rows.map((r) => ({
    ...r,
    project: (r.projectId && projectById.get(r.projectId)) || null,
    department: (r.departmentId && departmentById.get(r.departmentId)) || null,
    createdBy: (r.createdById && userById.get(r.createdById)) || null,
    chair: (r.chairUserId && userById.get(r.chairUserId)) || null,
  }));
};

const utcDayStart = (d: Date): Date =>
  new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

const addDays = (d: Date, days: number): Date => new Date(d.getTime() + days * 24 * 3600 * 1000);

/** "2 hours" | "90 min" | "1.5" → minutes (default 60). */
const parseDurationMinutes = (duration?: string | null): number => {
  if (!duration) return 60;
  const hours = duration.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hour)/i);
  if (hours) return Math.round(parseFloat(hours[1]) * 60);
  const mins = duration.match(/(\d+)\s*(?:m|min)/i);
  if (mins) return parseInt(mins[1], 10);
  const bare = duration.match(/^(\d+(?:\.\d+)?)$/);
  if (bare) return Math.round(parseFloat(bare[1]) * 60);
  return 60;
};

/** Combine UTC-midnight meetingDate with "HH:mm" meetingTime. */
const combineDateTime = (meetingDate: Date, meetingTime?: string | null): Date => {
  const d = new Date(meetingDate);
  if (meetingTime) {
    const m = meetingTime.match(/^(\d{1,2}):(\d{2})/);
    if (m) d.setUTCHours(parseInt(m[1], 10), parseInt(m[2], 10), 0, 0);
  }
  return d;
};

interface MeetingRollup {
  rsvpAccepted: number;
  rsvpTotal: number;
  actionsTotal: number;
  actionsOpen: number;
  actionsOverdue: number;
  carriedCount: number;
}

/** Batch rollups (RSVP + action items) for a set of meeting ids — two queries total. */
const buildRollups = async (ids: string[]): Promise<Map<string, MeetingRollup>> => {
  const map = new Map<string, MeetingRollup>();
  if (ids.length === 0) return map;
  const blank = (): MeetingRollup => ({
    rsvpAccepted: 0,
    rsvpTotal: 0,
    actionsTotal: 0,
    actionsOpen: 0,
    actionsOverdue: 0,
    carriedCount: 0,
  });
  const [participants, items] = await Promise.all([
    prisma.documentParticipant.findMany({
      where: { documentId: { in: ids }, userId: { not: null } },
      select: { documentId: true, invitationStatus: true },
    }),
    prisma.agendaItem.findMany({
      where: { documentId: { in: ids } },
      select: {
        documentId: true,
        category: true,
        status: true,
        dueDate: true,
        isCarriedForward: true,
        taskId: true,
      },
    }),
  ]);
  const taskIds = [...new Set(items.map((i) => i.taskId).filter(Boolean))] as string[];
  const linkedTasks = taskIds.length
    ? await prisma.task.findMany({ where: { id: { in: taskIds } }, select: { id: true, status: true } })
    : [];
  const taskStatusById = new Map(linkedTasks.map((t) => [t.id, t.status]));
  const now = Date.now();
  for (const p of participants) {
    const r = map.get(p.documentId) ?? blank();
    r.rsvpTotal += 1;
    if (p.invitationStatus === 'accepted') r.rsvpAccepted += 1;
    map.set(p.documentId, r);
  }
  for (const it of items) {
    const r = map.get(it.documentId) ?? blank();
    if (it.isCarriedForward) r.carriedCount += 1;
    if (it.category === 'action_item') {
      const linkedTaskStatus = it.taskId ? taskStatusById.get(it.taskId) : undefined;
      const status = effectiveActionStatus(it.status, linkedTaskStatus);
      r.actionsTotal += 1;
      if (OPEN_ACTION_STATUSES.includes(status)) {
        r.actionsOpen += 1;
      }
      if (isActionOverdue(it.status, it.dueDate, linkedTaskStatus, now)) {
        r.actionsOverdue += 1;
      }
    }
    map.set(it.documentId, r);
  }
  return map;
};

const withRollup = (meeting: any, rollups: Map<string, MeetingRollup>) => ({
  ...meeting,
  projected: false,
  rollup: rollups.get(meeting.id) ?? {
    rsvpAccepted: 0,
    rsvpTotal: 0,
    actionsTotal: 0,
    actionsOpen: 0,
    actionsOverdue: 0,
    carriedCount: 0,
  },
});

/**
 * Ghost projections: for each series the user can see, if the newest instance carries a
 * nextMeetingDate inside [from, to) and no sibling already exists on that day, emit a
 * dashed "projected" entry the UI can confirm into a real meeting.
 */
const buildProjections = async (
  userId: string,
  from: Date,
  to: Date,
): Promise<any[]> => {
  const sources = await prisma.document.findMany({
    where: {
      AND: [
        meetingScopeWhere(userId),
        { meetingSeriesId: { not: null } },
        { nextMeetingDate: { gte: from, lt: to } },
      ],
    },
    select: {
      id: true,
      title: true,
      meetingSeriesId: true,
      meetingDate: true,
      meetingTime: true,
      meetingDuration: true,
      nextMeetingDate: true,
      recurrenceType: true,
      projectId: true,
    },
    orderBy: { meetingDate: 'desc' },
  });
  if (sources.length === 0) return [];

  const sourceProjectIds = [...new Set(sources.map((s) => s.projectId).filter(Boolean))] as string[];
  const sourceProjects =
    sourceProjectIds.length > 0
      ? await prisma.project.findMany({
          where: { id: { in: sourceProjectIds } },
          select: { id: true, name: true, color: true },
        })
      : [];
  const sourceProjectById = new Map(sourceProjects.map((p) => [p.id, p]));

  // newest instance per series
  const bySeries = new Map<string, (typeof sources)[number]>();
  for (const s of sources) {
    if (s.meetingSeriesId && !bySeries.has(s.meetingSeriesId)) bySeries.set(s.meetingSeriesId, s);
  }
  const seriesIds = [...bySeries.keys()];
  const existing = await prisma.document.findMany({
    where: { meetingSeriesId: { in: seriesIds }, meetingDate: { gte: from } },
    select: { meetingSeriesId: true, meetingDate: true },
  });

  const projections: any[] = [];
  for (const [seriesId, src] of bySeries) {
    const target = src.nextMeetingDate!;
    const targetDay = utcDayStart(target).getTime();
    const alreadyCreated = existing.some(
      (e) =>
        e.meetingSeriesId === seriesId &&
        e.meetingDate &&
        utcDayStart(e.meetingDate).getTime() === targetDay,
    );
    if (alreadyCreated) continue;
    const base = src.title.replace(/\s*#\d+.*$/, '').trim() || src.title;
    projections.push({
      id: `projected-${src.id}`,
      projected: true,
      title: `${base} (next in series)`,
      meetingDate: target,
      meetingTime: src.meetingTime,
      meetingDuration: src.meetingDuration,
      meetingSeriesId: seriesId,
      recurrenceType: src.recurrenceType,
      sourceMeetingId: src.id,
      projectId: src.projectId,
      project: (src.projectId && sourceProjectById.get(src.projectId)) || null,
    });
  }
  return projections;
};

// ---------------------------------------------------------------------------
// GET /api/meetings/home
// ---------------------------------------------------------------------------

export const getMeetingHome = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const orgId = req.user!.organizationId;
    const homeKey = buildCacheKey(TAB_NS.meetingsHome, orgId, userId);
    const cachedHome = moduleReadCache.get<unknown>(homeKey);
    if (cachedHome !== undefined) {
      res.json(cachedHome);
      return;
    }
    const now = new Date();
    const todayStart = utcDayStart(now);
    const todayEnd = addDays(todayStart, 1);
    const upcomingEnd = addDays(todayStart, 8);
    const followSince = addDays(todayStart, -30);
    const scope = meetingScopeWhere(userId);

    const [
      today,
      upcoming,
      yourApproval,
      invites,
      changesRequested,
      unfinished,
      invitesPreview,
      followItems,
      drafts,
      recent,
      projections,
    ] = await Promise.all([
      prisma.document.findMany({
        where: { AND: [scope, { meetingDate: { gte: todayStart, lt: todayEnd } }] },
        select: meetingLightSelect,
        orderBy: { meetingTime: 'asc' },
      }),
      prisma.document.findMany({
        where: { AND: [scope, { meetingDate: { gte: todayEnd, lt: upcomingEnd } }] },
        select: meetingLightSelect,
        orderBy: { meetingDate: 'asc' },
        take: 20,
      }),
      prisma.document.count({ where: buildMeetingBucketWhere('yourApproval', userId) }),
      // Matches getMyInvitations pendingCount exactly (badge + drill-down parity).
      prisma.documentParticipant.count({ where: { userId, invitationStatus: 'pending' } }),
      prisma.document.count({ where: buildMeetingBucketWhere('changesRequested', userId) }),
      prisma.document.count({ where: buildMeetingBucketWhere('unfinished', userId) }),
      prisma.documentParticipant.findMany({
        where: { userId, invitationStatus: 'pending' },
        orderBy: { invitedAt: 'desc' },
        take: 5,
        select: {
          id: true,
          documentId: true,
          invitedAt: true,
          document: {
            select: { id: true, title: true, meetingDate: true, meetingTime: true, status: true },
          },
        },
      }),
      prisma.agendaItem.findMany({
        where: {
          category: 'action_item',
          document: { AND: [scope, { meetingDate: { gte: followSince } }] },
        },
        select: { documentId: true, status: true, dueDate: true, assignedToId: true, taskId: true },
      }),
      prisma.document.findMany({
        where: { createdById: userId, status: 'draft' },
        select: meetingLightSelect,
        orderBy: { updatedAt: 'desc' },
        take: 5,
      }),
      prisma.document.findMany({
        where: { AND: [scope, { status: { not: 'draft' } }] },
        select: meetingLightSelect,
        orderBy: { updatedAt: 'desc' },
        take: 5,
      }),
      buildProjections(userId, todayEnd, upcomingEnd),
    ]);

    // Single batched hydration for all four lists, then split back by length.
    const hydratedAll = await hydrateMeetingRefs([...today, ...upcoming, ...drafts, ...recent]);
    let cursor = 0;
    const todayH = hydratedAll.slice(cursor, (cursor += today.length));
    const upcomingH = hydratedAll.slice(cursor, (cursor += upcoming.length));
    const draftsH = hydratedAll.slice(cursor, (cursor += drafts.length));
    const recentH = hydratedAll.slice(cursor, (cursor += recent.length));

    const rollups = await buildRollups([...todayH, ...upcomingH].map((m) => m.id));

    const followTaskIds = [...new Set(followItems.map((i) => i.taskId).filter(Boolean))] as string[];
    const followLinkedTasks = followTaskIds.length
      ? await prisma.task.findMany({ where: { id: { in: followTaskIds } }, select: { id: true, status: true } })
      : [];
    const followTaskStatusById = new Map(followLinkedTasks.map((t) => [t.id, t.status]));

    const followThrough = {
      openActions: 0,
      overdueActions: 0,
      unassignedActions: 0,
      fromMeetings: new Set(followItems.map((i) => i.documentId)).size,
    };
    const nowMs = Date.now();
    for (const item of followItems) {
      const linkedTaskStatus = item.taskId ? followTaskStatusById.get(item.taskId) : undefined;
      const status = effectiveActionStatus(item.status, linkedTaskStatus);
      if (!OPEN_ACTION_STATUSES.includes(status)) continue;
      followThrough.openActions += 1;
      if (isActionOverdue(item.status, item.dueDate, linkedTaskStatus, nowMs)) {
        followThrough.overdueActions += 1;
      }
      if (!item.assignedToId) followThrough.unassignedActions += 1;
    }

    const upcomingWithGhosts = [
      ...upcomingH.map((m) => withRollup(m, rollups)),
      ...projections,
    ].sort((a, b) => {
      const ta = a.meetingDate ? new Date(a.meetingDate).getTime() : Number.MAX_SAFE_INTEGER;
      const tb = b.meetingDate ? new Date(b.meetingDate).getTime() : Number.MAX_SAFE_INTEGER;
      return ta - tb;
    });

    const homePayload = {
      today: todayH.map((m) => withRollup(m, rollups)),
      upcoming: upcomingWithGhosts,
      buckets: { yourApproval, invites, changesRequested, unfinished },
      invitesPreview,
      followThrough,
      drafts: draftsH,
      recent: recentH,
    };
    moduleReadCache.set(homeKey, homePayload);
    res.json(homePayload);
  } catch (error: any) {
    console.error('Meeting home error:', error);
    res.status(500).json({ error: 'Failed to load meetings home' });
  }
};

// ---------------------------------------------------------------------------
// GET /api/meetings/calendar?from&to
// ---------------------------------------------------------------------------

export const getMeetingCalendar = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const orgId = req.user!.organizationId;
    const from = req.query.from ? new Date(String(req.query.from)) : utcDayStart(new Date());
    const to = req.query.to ? new Date(String(req.query.to)) : addDays(from, 7);
    if (isNaN(from.getTime()) || isNaN(to.getTime())) {
      res.status(400).json({ error: 'Invalid from/to date' });
      return;
    }
    const projectId = req.query.projectId ? String(req.query.projectId) : undefined;
    const calKey = buildCacheKey(
      TAB_NS.meetingsCalendar,
      orgId,
      userId,
      fingerprintQuery([from.toISOString(), to.toISOString(), projectId]),
    );
    const cachedCal = moduleReadCache.get<unknown>(calKey);
    if (cachedCal !== undefined) {
      res.json(cachedCal);
      return;
    }

    const and: Record<string, unknown>[] = [
      meetingScopeWhere(userId),
      { meetingDate: { gte: from, lt: to } },
    ];
    if (projectId) and.push({ projectId });

    const [meetings, projections] = await Promise.all([
      prisma.document.findMany({
        where: { AND: and },
        select: meetingLightSelect,
        orderBy: { meetingDate: 'asc' },
      }),
      projectId ? Promise.resolve([]) : buildProjections(userId, from, to),
    ]);

    const [meetingsH, myParticipations] = await Promise.all([
      hydrateMeetingRefs(meetings),
      prisma.documentParticipant.findMany({
        where: { userId, documentId: { in: meetings.map((m) => m.id) } },
        select: { documentId: true, invitationStatus: true },
      }),
    ]);
    const rsvpByDoc = new Map(myParticipations.map((p) => [p.documentId, p.invitationStatus]));

    const events = [
      ...meetingsH.map((m) => {
        const start = m.meetingDate ? combineDateTime(m.meetingDate, m.meetingTime) : null;
        const end = start
          ? new Date(start.getTime() + parseDurationMinutes(m.meetingDuration) * 60000)
          : null;
        return {
          id: m.id,
          kind: 'meeting' as const,
          meetingId: m.id,
          seriesId: m.meetingSeriesId,
          title: m.title,
          start,
          end,
          status: m.status,
          phase: m.meetingPhase,
          location: m.meetingLocation,
          project: m.project,
          myInvitationStatus: rsvpByDoc.get(m.id) ?? null,
        };
      }),
      ...projections.map((p) => {
        const start = combineDateTime(new Date(p.meetingDate), p.meetingTime);
        return {
          id: p.id,
          kind: 'projected' as const,
          meetingId: p.sourceMeetingId,
          seriesId: p.meetingSeriesId,
          title: p.title,
          start,
          end: new Date(start.getTime() + parseDurationMinutes(p.meetingDuration) * 60000),
          status: 'projected',
          phase: 'projected',
          location: null,
          project: p.project,
          myInvitationStatus: null,
        };
      }),
    ];

    const calPayload = { from, to, events };
    moduleReadCache.set(calKey, calPayload);
    res.json(calPayload);
  } catch (error: any) {
    console.error('Meeting calendar error:', error);
    res.status(500).json({ error: 'Failed to load calendar' });
  }
};

// ---------------------------------------------------------------------------
// GET /api/meetings  (list)
// ---------------------------------------------------------------------------

export const getMeetingList = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const orgId = req.user!.organizationId;
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const pageSize = Math.min(100, Math.max(5, parseInt(String(req.query.pageSize || '30'), 10) || 30));

    const bucketParam = req.query.bucket ? String(req.query.bucket) : undefined;
    const validBuckets: MeetingBucket[] = ['yourApproval', 'invites', 'changesRequested', 'unfinished'];
    const bucket = validBuckets.includes(bucketParam as MeetingBucket)
      ? (bucketParam as MeetingBucket)
      : undefined;

    const listFp = fingerprintQuery([
      page,
      pageSize,
      bucket,
      req.query.q,
      req.query.status,
      req.query.phase,
      req.query.projectId,
      req.query.departmentId,
    ]);
    const listKey = buildCacheKey(TAB_NS.meetingsList, orgId, userId, listFp);

    const payload = await moduleReadCache.getOrLoad(
      listKey,
      async () => {
        const where = buildMeetingListWhere(userId, {
          bucket,
          q: req.query.q ? String(req.query.q) : undefined,
          status: req.query.status ? String(req.query.status) : undefined,
          phase: req.query.phase ? String(req.query.phase) : undefined,
          projectId: req.query.projectId ? String(req.query.projectId) : undefined,
          departmentId: req.query.departmentId ? String(req.query.departmentId) : undefined,
        });

        const [total, items] = await Promise.all([
          prisma.document.count({ where }),
          prisma.document.findMany({
            where,
            select: meetingLightSelect,
            orderBy: [{ meetingDate: 'desc' }, { updatedAt: 'desc' }],
            skip: (page - 1) * pageSize,
            take: pageSize,
          }),
        ]);

        const [itemsH, rollups] = await Promise.all([
          hydrateMeetingRefs(items),
          buildRollups(items.map((m) => m.id)),
        ]);

        return {
          total,
          page,
          pageSize,
          items: itemsH.map((m) => withRollup(m, rollups)),
        };
      },
      { route: 'meetings-list', orgId },
    );

    res.json(payload);
  } catch (error: any) {
    console.error('Meeting list error:', error);
    res.status(500).json({ error: 'Failed to load meetings' });
  }
};

// ---------------------------------------------------------------------------
// GET /api/meetings/:id/workspace
// ---------------------------------------------------------------------------

type WorkspaceState =
  | 'prepare'
  | 'live'
  | 'wrapup'
  | 'in_approval'
  | 'changes_requested'
  | 'rejected'
  | 'approved';

const deriveState = (status: string, phase: string): WorkspaceState => {
  if (status === 'approved') return 'approved';
  if (status === 'rejected') return 'rejected';
  if (status === 'changes_requested') return 'changes_requested';
  if (status === 'submitted') return 'in_approval';
  if (phase === 'live') return 'live';
  if (phase === 'finalized') return 'wrapup';
  return 'prepare';
};

const computeDisplayNumber = (itemNumber: number, parentItemNumber?: number | null): string => {
  if (parentItemNumber) return `${parentItemNumber}.${itemNumber % 100}`;
  return String(itemNumber);
};

export const getMeetingWorkspace = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;
    const isAdmin = req.user!.role === 'admin';

    // project/createdBy/chair are fetched separately: legacy documents can
    // reference deleted records, and including a required relation that
    // resolves to null makes the whole findUnique throw.
    const document = await prisma.document.findUnique({
      where: { id },
      include: {
        department: { select: { id: true, name: true } },
        documentType: { select: { id: true, name: true, displayName: true } },
        parentMeeting: {
          select: { id: true, title: true, sequenceNumber: true, meetingDate: true, status: true },
        },
        agendaItems: {
          include: {
            assignedTo: { select: { id: true, name: true, email: true } },
            reportTo: { select: { id: true, name: true, email: true } },
            decisionMaker: { select: { id: true, name: true, email: true } },
            parentAgendaItem: { select: { id: true, itemNumber: true, title: true } },
          },
          orderBy: { itemNumber: 'asc' },
        },
        participants: {
          include: { user: { select: { id: true, name: true, email: true } } },
          orderBy: { role: 'asc' },
        },
        attachments: { orderBy: { createdAt: 'desc' } },
        comments: {
          include: { user: { select: { id: true, name: true, email: true } } },
          orderBy: { createdAt: 'desc' },
        },
        sourceTasks: { select: { id: true, assigneeId: true, creatorId: true } },
      },
    });

    if (!document) {
      res.status(404).json({ error: 'Meeting not found' });
      return;
    }

    const refUserIds = [...new Set([document.createdById, document.chairUserId].filter(Boolean))] as string[];
    const [project, refUsers] = await Promise.all([
      document.projectId
        ? prisma.project.findUnique({
            where: { id: document.projectId },
            select: { id: true, name: true, color: true },
          })
        : null,
      refUserIds.length > 0
        ? prisma.user.findMany({
            where: { id: { in: refUserIds } },
            select: { id: true, name: true, email: true },
          })
        : [],
    ]);
    const refUserById = new Map(refUsers.map((u) => [u.id, u]));
    const createdByUser = (document.createdById && refUserById.get(document.createdById)) || null;
    const chairUser = (document.chairUserId && refUserById.get(document.chairUserId)) || null;

    // Same MOM access gate as getDocumentById.
    const typeName = `${document.documentType?.name || ''} ${document.documentType?.displayName || ''}`.toLowerCase();
    const isMOM = typeName.includes('mom') || typeName.includes('minutes');
    const isCreator = document.createdById === userId;
    const isChair = document.chairUserId === userId;
    const isParticipant = document.participants.some((p) => p.userId === userId);
    const hasRelatedTask = document.sourceTasks.some(
      (t) => t.assigneeId === userId || t.creatorId === userId,
    );
    if (isMOM && !isCreator && !isParticipant && !hasRelatedTask && !isAdmin && !isChair) {
      res.status(403).json({ error: 'Access denied: not a participant of this meeting' });
      return;
    }

    let approvers: any[] = [];
    try {
      approvers = (
        await prisma.documentApprover.findMany({
          where: { documentId: id },
          include: { approver: { select: { id: true, name: true, email: true } } },
          orderBy: { levelOrder: 'asc' },
        })
      ).filter((a) => a.approver !== null);
    } catch (approverError: any) {
      console.warn('Workspace: failed to fetch approvers:', approverError?.message);
    }

    // Agenda item `status` is set once when the item/task is created and is never
    // written back to when the linked Task later moves through in_progress /
    // pending_approval / completed / rejected. Pull the live task status so a
    // completed or approved task doesn't keep showing as "open"/"overdue" here.
    const linkedTaskIds = [
      ...new Set(document.agendaItems.map((i: any) => i.taskId).filter(Boolean)),
    ] as string[];
    const linkedTasks = linkedTaskIds.length
      ? await prisma.task.findMany({ where: { id: { in: linkedTaskIds } }, select: { id: true, status: true } })
      : [];
    const linkedTaskStatusById = new Map(linkedTasks.map((t) => [t.id, t.status]));

    const agendaItems = document.agendaItems.map((item: any) => {
      const taskStatus = item.taskId ? linkedTaskStatusById.get(item.taskId) ?? null : null;
      return {
        ...item,
        displayNumber:
          item.displayNumber || computeDisplayNumber(item.itemNumber, item.parentAgendaItem?.itemNumber),
        taskStatus,
        effectiveStatus: effectiveActionStatus(item.status, taskStatus),
      };
    });

    const myPendingApprover = approvers.find(
      (a) => a.approverUserId === userId && a.status === 'pending',
    );
    const allApproved = approvers.length > 0 && approvers.every((a) => a.status === 'approved');

    const permissions = {
      isCreator,
      isChair,
      isAdmin,
      canEdit:
        isCreator &&
        (document.status === 'draft' ||
          document.status === 'changes_requested' ||
          (document.status === 'submitted' && approvers.length > 0 && !allApproved)),
      canSubmit:
        isCreator && (document.status === 'draft' || document.status === 'changes_requested'),
      canApprove: Boolean(myPendingApprover) && document.status === 'submitted',
      canStartSession:
        (isCreator || isChair || isAdmin) &&
        document.status === 'draft' &&
        document.meetingPhase !== 'finalized',
      canGenerateTasks: isCreator || isAdmin,
    };

    const state = deriveState(document.status, document.meetingPhase);

    // A carried-forward copy of an action item can coexist with a freshly authored
    // one linked to the same task (surfaced once, tagged, on the frontend) — dedupe
    // here too so the KPI counts match what's actually shown.
    const rawActionItems = agendaItems.filter((i: any) => i.category === 'action_item');
    const dedupedActionItemsByKey = new Map<string, any>();
    for (const item of rawActionItems) {
      const key = item.taskId || item.id;
      const existing = dedupedActionItemsByKey.get(key);
      if (!existing) {
        dedupedActionItemsByKey.set(key, item);
      } else if (existing.isCarriedForward && !item.isCarriedForward) {
        dedupedActionItemsByKey.set(key, item);
      }
    }
    const actionItems = [...dedupedActionItemsByKey.values()];
    const internalParticipants = document.participants.filter((p) => p.userId);
    const health = {
      finishedAt: document.meetingFinishedAt,
      attendanceAccepted: internalParticipants.filter((p) => p.invitationStatus === 'accepted')
        .length,
      attendanceTotal: internalParticipants.length,
      decisionsCount: agendaItems.filter((i: any) => i.category === 'decision' || i.decision)
        .length,
      actionsTotal: actionItems.length,
      actionsOpen: actionItems.filter((i: any) => OPEN_ACTION_STATUSES.includes(i.effectiveStatus)).length,
      actionsMissingTask: actionItems.filter((i: any) => i.assignedToId && !i.taskId).length,
    };

    const { sourceTasks, ...meetingRest } = document as any;

    res.json({
      meeting: {
        ...meetingRest,
        project,
        createdBy: createdByUser,
        chair: chairUser,
        agendaItems,
        approvers,
      },
      permissions,
      state,
      health,
    });
  } catch (error: any) {
    console.error('Meeting workspace error:', error);
    res.status(500).json({ error: 'Failed to load meeting workspace' });
  }
};

// ---------------------------------------------------------------------------
// ICS export
// ---------------------------------------------------------------------------

const icsEscape = (s: string): string =>
  s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

const icsDateTime = (d: Date): string => {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00`;
};

const buildVEvent = (m: {
  id: string;
  title: string;
  meetingDate: Date | null;
  meetingTime: string | null;
  meetingDuration: string | null;
  meetingLocation: string | null;
  summary?: string | null;
}): string | null => {
  if (!m.meetingDate) return null;
  const start = combineDateTime(m.meetingDate, m.meetingTime);
  const end = new Date(start.getTime() + parseDurationMinutes(m.meetingDuration) * 60000);
  const lines = [
    'BEGIN:VEVENT',
    `UID:approvax-meeting-${m.id}`,
    `DTSTAMP:${icsDateTime(new Date())}`,
    `DTSTART:${icsDateTime(start)}`,
    `DTEND:${icsDateTime(end)}`,
    `SUMMARY:${icsEscape(m.title)}`,
  ];
  if (m.meetingLocation) lines.push(`LOCATION:${icsEscape(m.meetingLocation)}`);
  if (m.summary) lines.push(`DESCRIPTION:${icsEscape(m.summary)}`);
  lines.push('END:VEVENT');
  return lines.join('\r\n');
};

const wrapCalendar = (events: string[]): string =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//ApprovaX//Meetings//EN',
    'CALSCALE:GREGORIAN',
    ...events,
    'END:VCALENDAR',
  ].join('\r\n');

export const getMeetingIcs = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;
    const meeting = await prisma.document.findFirst({
      where: { AND: [{ id }, meetingScopeWhere(userId)] },
      select: {
        id: true,
        title: true,
        meetingDate: true,
        meetingTime: true,
        meetingDuration: true,
        meetingLocation: true,
        summary: true,
      },
    });
    if (!meeting) {
      res.status(404).json({ error: 'Meeting not found' });
      return;
    }
    const event = buildVEvent(meeting);
    if (!event) {
      res.status(400).json({ error: 'Meeting has no scheduled date' });
      return;
    }
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="meeting-${meeting.id}.ics"`);
    res.send(wrapCalendar([event]));
  } catch (error: any) {
    console.error('Meeting ICS error:', error);
    res.status(500).json({ error: 'Failed to export meeting' });
  }
};

export const getMyMeetingsIcs = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const from = addDays(utcDayStart(new Date()), -7);
    const to = addDays(from, 97);
    const meetings = await prisma.document.findMany({
      where: { AND: [meetingScopeWhere(userId), { meetingDate: { gte: from, lt: to } }] },
      select: {
        id: true,
        title: true,
        meetingDate: true,
        meetingTime: true,
        meetingDuration: true,
        meetingLocation: true,
        summary: true,
      },
      orderBy: { meetingDate: 'asc' },
    });
    const events = meetings
      .map(buildVEvent)
      .filter((e): e is string => Boolean(e));
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="approvax-meetings.ics"');
    res.send(wrapCalendar(events));
  } catch (error: any) {
    console.error('Meetings ICS feed error:', error);
    res.status(500).json({ error: 'Failed to export meetings' });
  }
};
