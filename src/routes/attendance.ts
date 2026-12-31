import { Router, Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import prisma from '../database';
import { authenticate, AuthRequest } from '../middleware/auth';
import {
  calculateAttendance,
  istDay,
  MAX_ACCURACY_METERS,
  MAX_SESSION_MS,
  SiteSnapshot,
  TrackRecord,
} from '../services/attendanceCalculation';
import { describePolygon, GeoPoint, locateIn, MAX_POLYGON_POINTS } from '../services/attendanceGeo';
import {
  DayPlan,
  evaluateVisits,
  GroupDef,
  LocationDef,
  PlanDef,
  PlanMode,
  PlanStop,
  resolveDayPlan,
  ScheduleType,
} from '../services/attendancePlans';
import { attendanceLocks, attendanceSyncConfig, getDeviceSchedule } from '../services/attendanceSchedule';
import { endPhotoId, readAttendancePhoto, saveAttendancePhoto } from '../services/attendancePhotos';

const router = Router();
router.use(authenticate);

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

type Handler = (req: AuthRequest, res: Response) => Promise<void>;
const handle = (fn: Handler) => (req: AuthRequest, res: Response, _next: NextFunction) => {
  fn(req, res).catch((err) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    if (err?.code === 'P2025') {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    console.error('[attendance]', err?.message || err);
    res.status(500).json({ error: 'Attendance request failed' });
  });
};

function orgOf(req: AuthRequest): string {
  const org = req.user?.organizationId;
  if (!org) throw new HttpError(403, 'Organization account required');
  return org;
}

const isAdmin = (req: AuthRequest) => req.user?.role === 'admin' || !!req.user?.isSuperAdmin;
const canViewTeam = (req: AuthRequest) => isAdmin(req) || req.user?.role === 'director';
const canConfigureAttendance = (req: AuthRequest) => isAdmin(req);

function requireAttendancePermission(req: AuthRequest, _resource?: string, _action?: string) {
  if (!isAdmin(req)) throw new HttpError(403, 'Only admins can configure attendance');
}

function requireAdmin(req: AuthRequest) {
  if (!isAdmin(req)) throw new HttpError(403, 'Only admins can configure attendance');
}

const ID = /^[A-Za-z0-9_-]{8,80}$/;
function validId(v: unknown, name: string): string {
  if (typeof v !== 'string' || !ID.test(v)) throw new HttpError(400, `Invalid ${name}`);
  return v;
}

function num(v: unknown, min: number, max: number, name: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new HttpError(400, `Invalid ${name}`);
  }
  return v;
}

function time(v: unknown, name: string): number {
  if (typeof v !== 'string') throw new HttpError(400, `Invalid ${name}`);
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw new HttpError(400, `Invalid ${name}`);
  return t;
}

function nameOf(v: unknown, label: string): string {
  const name = typeof v === 'string' ? v.trim() : '';
  if (!name || name.length > 120) throw new HttpError(400, `Enter a ${label} (up to 120 characters)`);
  return name;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
function validDay(v: unknown): string {
  if (typeof v !== 'string' || !DAY.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) {
    throw new HttpError(400, 'Invalid date');
  }
  return v;
}

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
function validClock(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !CLOCK.test(v)) throw new HttpError(400, 'Use HH:MM for times');
  return v;
}

function idList(v: unknown, label: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > 1000 || v.some((x) => typeof x !== 'string' || x.length > 80)) {
    throw new HttpError(400, `Invalid ${label}`);
  }
  return [...new Set(v as string[])];
}

const json = (v: unknown) => v as Prisma.InputJsonValue;

// ---------- Organization setup cache ----------

type Setup = { locations: LocationDef[]; groups: GroupDef[]; plans: PlanDef[] };
const setupCache = new Map<string, { value: Setup; at: number }>();
const setupLoads = new Map<string, Promise<Setup>>();

function toLocation(row: any): LocationDef {
  const polygon = row.shape === 'polygon' && Array.isArray(row.polygon) ? (row.polygon as GeoPoint[]) : undefined;
  return {
    id: row.id,
    name: row.name,
    latitude: row.latitude,
    longitude: row.longitude,
    radiusMeters: row.radiusMeters,
    exitBufferMeters: row.exitBufferMeters,
    shape: polygon ? 'polygon' : 'circle',
    polygon,
    enabled: row.enabled,
    photoRequired: row.photoRequired,
    punchOutPhotoRequired: row.punchOutPhotoRequired === true,
    // Sites created before visit plans existed apply to everyone.
    isDefault: row.isDefault ?? true,
  };
}

function toPlan(row: any): PlanDef {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    mode: row.mode,
    scheduleType: row.scheduleType,
    startDate: row.startDate ?? null,
    endDate: row.endDate ?? null,
    weekdays: row.weekdays ?? [],
    skipDates: row.skipDates ?? [],
    groupIds: row.groupIds ?? [],
    userIds: row.userIds ?? [],
    allUsers: !!row.allUsers,
    replaceGroupPlans: !!row.replaceGroupPlans,
    stops: Array.isArray(row.stops) ? row.stops : [],
  };
}

async function loadSetup(org: string): Promise<Setup> {
  const [locations, groups, plans] = await Promise.all([
    prisma.attendanceSite.findMany({ where: { organizationId: org }, orderBy: { createdAt: 'asc' } }),
    prisma.attendanceGroup.findMany({ where: { organizationId: org }, orderBy: { createdAt: 'asc' } }),
    prisma.attendancePlan.findMany({ where: { organizationId: org }, orderBy: { createdAt: 'asc' } }),
  ]);
  return {
    locations: locations.map(toLocation),
    groups: groups.map((g) => ({ id: g.id, name: g.name, memberIds: g.memberIds ?? [] })),
    plans: plans.map(toPlan),
  };
}

async function getSetup(org: string): Promise<Setup> {
  const cached = setupCache.get(org);
  if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.value;
  const loading = setupLoads.get(org);
  if (loading) return loading;
  const p = loadSetup(org).then((value) => {
    if (setupLoads.get(org) === p) setupCache.set(org, { value, at: Date.now() });
    return value;
  });
  setupLoads.set(org, p);
  try {
    return await p;
  } finally {
    if (setupLoads.get(org) === p) setupLoads.delete(org);
  }
}

function invalidate(org: string) {
  setupCache.delete(org);
  setupLoads.delete(org);
}

async function dayPlanFor(org: string, userId: string, day: string): Promise<DayPlan> {
  const s = await getSetup(org);
  return resolveDayPlan(userId, day, s.locations, s.groups, s.plans);
}

/** Single-site summary kept for older mobile versions. */
function primarySite(plan: DayPlan) {
  const first = plan.locations[0];
  if (!first) return null;
  return {
    name: plan.locations.length > 1 ? `${plan.locations.length} locations` : first.name,
    latitude: first.latitude,
    longitude: first.longitude,
    radiusMeters: first.radiusMeters,
    exitBufferMeters: first.exitBufferMeters,
    enabled: true,
    photoRequired: plan.photoRequired,
    punchOutPhotoRequired: !!plan.punchOutPhotoRequired,
  };
}

function sampleSetupEnabled(req: AuthRequest): boolean {
  const flag = process.env.ATTENDANCE_SAMPLE_SETUP;
  if (flag === 'true') return true;
  if (flag === 'false') return false;
  const urls = `${process.env.PUBLIC_API_URL ?? ''} ${process.env.FRONTEND_URL ?? ''}`.toLowerCase();
  if (urls.includes('testing')) return true;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase();
  if (host.split(':')[0] === 'api-testing.approvax360.cloud') return true;
  return process.env.NODE_ENV !== 'production' && /localhost|127\.0\.0\.1/.test(urls);
}

const SUMMARY_SELECT = {
  id: true,
  userId: true,
  userName: true,
  clientSessionId: true,
  day: true,
  startedAt: true,
  endedAt: true,
  status: true,
  presence: true,
  rejectionReason: true,
  site: true,
  visits: true,
  segments: true,
  insideSeconds: true,
  outsideSeconds: true,
  unknownSeconds: true,
  calculatedUntil: true,
  lastSyncedAt: true,
  hasPhoto: true,
  hasEndPhoto: true,
  endLocation: true,
  flags: true,
} as const;

function summary(s: any) {
  const { records: _records, plan: _plan, ...rest } = s;
  return rest;
}

function compute(session: { startedAt: Date; site: unknown; plan: unknown }, endMs: number | null, records: TrackRecord[]) {
  const startMs = session.startedAt.getTime();
  const plan = session.plan as DayPlan | null;
  const sites = plan?.locations?.length ? plan.locations : (session.site as SiteSnapshot);
  const calc = calculateAttendance(startMs, endMs, records, sites);
  const visits = plan?.plans
    ? evaluateVisits(plan, calc.segments, startMs, calc.calculatedUntil.getTime(), endMs !== null)
    : undefined;
  return {
    ...calc,
    segments: json(calc.segments),
    ...(visits ? { visits: json(visits) } : {}),
  };
}

router.get(
  '/config',
  handle(async (req, res) => {
    const org = orgOf(req);
    const day = typeof req.query.day === 'string' && req.query.day ? validDay(req.query.day) : istDay(Date.now());
    const plan = await dayPlanFor(org, req.user!.userId, day);
    const deviceId = req.query.deviceId;
    const schedule =
      typeof deviceId === 'string' && deviceId
        ? await getDeviceSchedule(org, req.user!.userId, validId(deviceId, 'device'))
        : null;
    res.json({
      site: primarySite(plan),
      plan,
      schedule,
      canConfigure: await canConfigureAttendance(req),
      canViewTeam: await canViewTeam(req),
      sampleSetupAvailable: isAdmin(req) && sampleSetupEnabled(req),
      serverTime: new Date().toISOString(),
    });
  }),
);

router.get(
  '/plan',
  handle(async (req, res) => {
    const org = orgOf(req);
    const day = typeof req.query.day === 'string' && req.query.day ? validDay(req.query.day) : istDay(Date.now());
    let userId = req.user!.userId;
    if (typeof req.query.userId === 'string' && req.query.userId && req.query.userId !== userId) {
      if (!(await canViewTeam(req))) throw new HttpError(403, 'You do not have permission to view this plan');
      userId = req.query.userId;
    }
    res.json({ plan: await dayPlanFor(org, userId, day) });
  }),
);

// ---------- Setup management ----------

async function orgUsers(org: string) {
  return prisma.user.findMany({
    where: { organizationId: org, active: true },
    select: { id: true, name: true, email: true, role: true },
    orderBy: { name: 'asc' },
  });
}

async function checkUsers(org: string, ids: string[]) {
  if (!ids.length) return;
  const found = await prisma.user.count({ where: { organizationId: org, id: { in: ids } } });
  if (found !== ids.length) throw new HttpError(400, 'One or more selected users are not in this organization');
}

router.get(
  '/setup',
  handle(async (req, res) => {
    if (!(await canConfigureAttendance(req))) throw new HttpError(403, 'You do not have permission to configure attendance');
    const org = orgOf(req);
    const [setup, users] = await Promise.all([getSetup(org), orgUsers(org)]);
    res.json({ ...setup, users });
  }),
);

function parseLocationBody(b: any, userId: string) {
  const name = nameOf(b.name, 'location name');
  const exitBufferMeters = Math.round(num(b.exitBufferMeters ?? 30, 0, 1000, 'exit buffer (0–1000 m)'));
  const shape: 'circle' | 'polygon' = b.shape === 'polygon' ? 'polygon' : 'circle';
  let latitude: number;
  let longitude: number;
  let radiusMeters: number;
  let polygon: GeoPoint[] | null = null;

  if (shape === 'polygon') {
    if (!Array.isArray(b.polygon) || b.polygon.length > MAX_POLYGON_POINTS) {
      throw new HttpError(400, `Draw a polygon with 3 to ${MAX_POLYGON_POINTS} points`);
    }
    polygon = b.polygon.map((p: any) => ({
      latitude: num(p?.latitude, -90, 90, 'polygon latitude'),
      longitude: num(p?.longitude, -180, 180, 'polygon longitude'),
    }));
    try {
      ({ latitude, longitude, radiusMeters } = describePolygon(polygon!));
    } catch (e: any) {
      throw new HttpError(400, e.message);
    }
  } else {
    latitude = num(b.latitude, -90, 90, 'latitude');
    longitude = num(b.longitude, -180, 180, 'longitude');
    radiusMeters = Math.round(num(b.radiusMeters ?? 100, 20, 10000, 'radius (20–10000 m)'));
  }

  return {
    name,
    latitude,
    longitude,
    radiusMeters,
    exitBufferMeters,
    shape,
    polygon: polygon ? json(polygon) : null,
    enabled: b.enabled !== false,
    photoRequired: b.photoRequired !== false,
    punchOutPhotoRequired: b.punchOutPhotoRequired === true,
    isDefault: b.isDefault === true,
    updatedById: userId,
  };
}

async function createLocation(org: string, data: ReturnType<typeof parseLocationBody> & { isSample?: boolean }) {
  try {
    return await prisma.attendanceSite.create({ data: { organizationId: org, ...data } });
  } catch (err: any) {
    // Older deployments may still have the single-site unique index.
    if (err?.code !== 'P2002') throw err;
    await prisma.$runCommandRaw({ dropIndexes: 'attendance_sites', index: 'organizationId_1' });
    await prisma.$runCommandRaw({
      createIndexes: 'attendance_sites',
      indexes: [{ key: { organizationId: 1 }, name: 'organizationId_1' }],
    });
    return prisma.attendanceSite.create({ data: { organizationId: org, ...data } });
  }
}

router.post(
  '/locations',
  handle(async (req, res) => {
    await requireAttendancePermission(req, 'attendance.locations', 'create');
    const org = orgOf(req);
    const data = parseLocationBody(req.body ?? {}, req.user!.userId);
    const row = await attendanceLocks.run(`setup:${org}`, () => createLocation(org, data));
    invalidate(org);
    res.status(201).json({ location: toLocation(row) });
  }),
);

router.put(
  '/locations/:id',
  handle(async (req, res) => {
    await requireAttendancePermission(req, 'attendance.locations', 'edit');
    const org = orgOf(req);
    const data = parseLocationBody(req.body ?? {}, req.user!.userId);
    const existing = await prisma.attendanceSite.findFirst({ where: { id: req.params.id, organizationId: org } });
    if (!existing) throw new HttpError(404, 'Location not found');
    const row = await prisma.attendanceSite.update({ where: { id: existing.id }, data });
    invalidate(org);
    res.json({ location: toLocation(row) });
  }),
);

router.delete(
  '/locations/:id',
  handle(async (req, res) => {
    await requireAttendancePermission(req, 'attendance.locations', 'delete');
    const org = orgOf(req);
    const setup = await loadSetup(org);
    const users = setup.plans.filter((p) => p.stops.some((s) => s.locationId === req.params.id));
    if (users.length) {
      throw new HttpError(409, `Remove this location from ${users.map((p) => p.name).join(', ')} first`);
    }
    const { count } = await prisma.attendanceSite.deleteMany({ where: { id: req.params.id, organizationId: org } });
    if (!count) throw new HttpError(404, 'Location not found');
    invalidate(org);
    res.json({ ok: true });
  }),
);

async function parseGroupBody(org: string, b: any) {
  const name = nameOf(b.name, 'group name');
  const memberIds = idList(b.memberIds, 'members');
  await checkUsers(org, memberIds);
  return { name, memberIds };
}

router.post(
  '/groups',
  handle(async (req, res) => {
    await requireAttendancePermission(req, 'attendance.groups', 'create');
    const org = orgOf(req);
    const data = await parseGroupBody(org, req.body ?? {});
    const group = await prisma.attendanceGroup.create({ data: { organizationId: org, ...data } });
    invalidate(org);
    res.status(201).json({ group });
  }),
);

router.put(
  '/groups/:id',
  handle(async (req, res) => {
    await requireAttendancePermission(req, 'attendance.groups', 'edit');
    const org = orgOf(req);
    const data = await parseGroupBody(org, req.body ?? {});
    const { count } = await prisma.attendanceGroup.updateMany({ where: { id: req.params.id, organizationId: org }, data });
    if (!count) throw new HttpError(404, 'Group not found');
    invalidate(org);
    res.json({ group: { id: req.params.id, ...data } });
  }),
);

router.delete(
  '/groups/:id',
  handle(async (req, res) => {
    await requireAttendancePermission(req, 'attendance.groups', 'delete');
    const org = orgOf(req);
    const setup = await loadSetup(org);
    const plans = setup.plans.filter((p) => p.groupIds.includes(req.params.id));
    if (plans.length) {
      throw new HttpError(409, `Remove this group from ${plans.map((p) => p.name).join(', ')} first`);
    }
    const { count } = await prisma.attendanceGroup.deleteMany({ where: { id: req.params.id, organizationId: org } });
    if (!count) throw new HttpError(404, 'Group not found');
    invalidate(org);
    res.json({ ok: true });
  }),
);

async function parsePlanBody(org: string, b: any) {
  const name = nameOf(b.name, 'plan name');
  const mode = b.mode as PlanMode;
  if (!['any', 'all', 'sequence'].includes(mode)) throw new HttpError(400, 'Choose how the locations are visited');
  const scheduleType = b.scheduleType as ScheduleType;
  if (!['always', 'once', 'weekly'].includes(scheduleType)) throw new HttpError(400, 'Choose when this plan runs');

  const startDate = b.startDate ? validDay(b.startDate) : null;
  const endDate = b.endDate && scheduleType !== 'once' ? validDay(b.endDate) : null;
  if (scheduleType === 'once' && !startDate) throw new HttpError(400, 'Choose the date of the visit');
  if (startDate && endDate && endDate < startDate) throw new HttpError(400, 'End date is before start date');

  const weekdays = scheduleType === 'weekly'
    ? [...new Set((Array.isArray(b.weekdays) ? b.weekdays : []).map((d: unknown) => num(d, 0, 6, 'weekday')))] as number[]
    : [];
  if (scheduleType === 'weekly' && !weekdays.length) throw new HttpError(400, 'Choose at least one weekday');
  const skipDates = [...new Set<string>((Array.isArray(b.skipDates) ? b.skipDates : []).map(validDay))].slice(0, 400);

  const groupIds = idList(b.groupIds, 'groups');
  const userIds = idList(b.userIds, 'users');
  const allUsers = b.allUsers === true;
  if (!allUsers && !groupIds.length && !userIds.length) throw new HttpError(400, 'Assign this plan to a group or user');

  const setup = await loadSetup(org);
  if (groupIds.some((g) => !setup.groups.some((x) => x.id === g))) throw new HttpError(400, 'Unknown group');
  await checkUsers(org, userIds);

  if (!Array.isArray(b.stops) || !b.stops.length || b.stops.length > 30) {
    throw new HttpError(400, 'Add between 1 and 30 locations to the plan');
  }
  const stops: PlanStop[] = b.stops.map((s: any) => {
    if (!setup.locations.some((l) => l.id === s?.locationId)) throw new HttpError(400, 'Choose a location for every stop');
    const startTime = validClock(s.startTime);
    const endTime = validClock(s.endTime);
    if (startTime && endTime && endTime <= startTime) throw new HttpError(400, 'A stop must end after it starts');
    return {
      locationId: s.locationId,
      startTime,
      endTime,
      minStayMinutes: Math.round(num(s.minStayMinutes ?? 0, 0, 960, 'minimum stay')),
      strictWindow: s.strictWindow === true && !!(startTime || endTime),
    };
  });

  return {
    name,
    enabled: b.enabled !== false,
    mode,
    scheduleType,
    startDate,
    endDate,
    weekdays,
    skipDates,
    groupIds,
    userIds,
    allUsers,
    replaceGroupPlans: b.replaceGroupPlans === true,
    stops: json(stops),
  };
}

router.post(
  '/plans',
  handle(async (req, res) => {
    await requireAttendancePermission(req, 'attendance.plans', 'create');
    const org = orgOf(req);
    const data = await parsePlanBody(org, req.body ?? {});
    const row = await prisma.attendancePlan.create({ data: { organizationId: org, ...data } });
    invalidate(org);
    res.status(201).json({ plan: toPlan(row) });
  }),
);

router.put(
  '/plans/:id',
  handle(async (req, res) => {
    await requireAttendancePermission(req, 'attendance.plans', 'edit');
    const org = orgOf(req);
    const data = await parsePlanBody(org, req.body ?? {});
    const existing = await prisma.attendancePlan.findFirst({ where: { id: req.params.id, organizationId: org } });
    if (!existing) throw new HttpError(404, 'Plan not found');
    const row = await prisma.attendancePlan.update({ where: { id: existing.id }, data });
    invalidate(org);
    res.json({ plan: toPlan(row) });
  }),
);

router.delete(
  '/plans/:id',
  handle(async (req, res) => {
    await requireAttendancePermission(req, 'attendance.plans', 'delete');
    const org = orgOf(req);
    const { count } = await prisma.attendancePlan.deleteMany({ where: { id: req.params.id, organizationId: org } });
    if (!count) throw new HttpError(404, 'Plan not found');
    invalidate(org);
    res.json({ ok: true });
  }),
);

// ---------- Testing-environment sample data ----------

async function clearSample(org: string) {
  const where = { organizationId: org, isSample: true };
  await prisma.attendancePlan.deleteMany({ where });
  await prisma.attendanceGroup.deleteMany({ where });
  await prisma.attendanceSite.deleteMany({ where });
}

router.post(
  '/sample-setup',
  handle(async (req, res) => {
    await requireAdmin(req);
    if (!sampleSetupEnabled(req)) throw new HttpError(403, 'Sample data is only available on the testing environment');
    const org = orgOf(req);
    const b = req.body ?? {};
    const lat = num(b.latitude ?? 18.5204, -89, 89, 'latitude');
    const lng = num(b.longitude ?? 73.8567, -179, 179, 'longitude');
    const me = req.user!.userId;
    const others = (await orgUsers(org)).filter((u) => u.id !== me).slice(0, 2).map((u) => u.id);

    await attendanceLocks.run(`setup:${org}`, async () => {
      await clearSample(org);
      const offset = (north: number, east: number) => ({
        latitude: lat + north / 111320,
        longitude: lng + east / (111320 * Math.cos((lat * Math.PI) / 180)),
      });
      const make = (name: string, p: GeoPoint, extra: Partial<{ shape: string; polygon: GeoPoint[]; radiusMeters: number }> = {}) =>
        createLocation(org, {
          ...parseLocationBody(
            { name, ...p, radiusMeters: 120, exitBufferMeters: 30, photoRequired: false, isDefault: false, ...extra },
            me,
          ),
          isSample: true,
        });

      const a = await make('Sample Office', offset(0, 0));
      const c = await make('Sample Client Site', offset(0, 1500));
      const center = offset(1500, 800);
      const corner = (n: number, e: number) => ({ latitude: center.latitude + n / 111320, longitude: center.longitude + e / (111320 * Math.cos((lat * Math.PI) / 180)) });
      const d = await make('Sample Warehouse', center, {
        shape: 'polygon',
        polygon: [corner(-120, -150), corner(-120, 150), corner(120, 150), corner(120, -150)],
      });

      const group = await prisma.attendanceGroup.create({
        data: { organizationId: org, name: 'Sample Field Team', memberIds: [me, ...others], isSample: true },
      });
      const today = istDay(Date.now());
      const stop = (locationId: string, startTime: string | null, endTime: string | null, minStayMinutes: number) => ({
        locationId, startTime, endTime, minStayMinutes, strictWindow: false,
      });
      await prisma.attendancePlan.create({
        data: {
          organizationId: org,
          name: 'Sample weekly visits',
          enabled: true,
          mode: 'sequence',
          scheduleType: 'weekly',
          startDate: today,
          weekdays: [1, 2, 3, 4, 5, 6],
          skipDates: [],
          groupIds: [group.id],
          userIds: [],
          allUsers: false,
          replaceGroupPlans: false,
          stops: json([stop(a.id, '09:00', '11:00', 30), stop(c.id, '12:00', '14:00', 20), stop(d.id, '15:00', '17:00', 20)]),
          isSample: true,
        },
      });
      await prisma.attendancePlan.create({
        data: {
          organizationId: org,
          name: 'Sample one-time visit',
          enabled: true,
          mode: 'any',
          scheduleType: 'once',
          startDate: today,
          weekdays: [],
          skipDates: [],
          groupIds: [],
          userIds: [me],
          allUsers: false,
          replaceGroupPlans: false,
          stops: json([stop(c.id, null, null, 0)]),
          isSample: true,
        },
      });
    });
    invalidate(org);
    res.status(201).json({ ok: true });
  }),
);

router.delete(
  '/sample-setup',
  handle(async (req, res) => {
    await requireAdmin(req);
    if (!sampleSetupEnabled(req)) throw new HttpError(403, 'Sample data is only available on the testing environment');
    const org = orgOf(req);
    await attendanceLocks.run(`setup:${org}`, () => clearSample(org));
    invalidate(org);
    res.json({ ok: true });
  }),
);

// ---------- Sync ----------

function parseLocation(v: any, name: string) {
  if (!v || typeof v !== 'object') throw new HttpError(400, `Invalid ${name}`);
  return {
    latitude: num(v.latitude, -90, 90, `${name} latitude`),
    longitude: num(v.longitude, -180, 180, `${name} longitude`),
    accuracy: num(v.accuracy, 0, 100000, `${name} accuracy`),
    isMocked: v.isMocked === true,
  };
}

function parsePhoto(v: unknown): { data: string; mimeType: string } | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > 1_400_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(v)) {
    throw new HttpError(400, 'Invalid or oversized punch-in photo');
  }
  const buf = Buffer.from(v, 'base64');
  if (buf.length > 1024 * 1024) throw new HttpError(400, 'Punch-in photo must be 1 MB or less');
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { data: v, mimeType: 'image/jpeg' };
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { data: v, mimeType: 'image/png' };
  }
  throw new HttpError(400, 'Punch-in photo must be a JPEG or PNG image');
}

const MAX_SESSION_RECORDS = 6000;

router.post(
  '/sync',
  handle(async (req, res) => {
    const org = orgOf(req);
    const userId = req.user!.userId;
    const b = req.body ?? {};
    const deviceId = validId(b.deviceId, 'device');
    const s = b.session;
    if (!s || typeof s !== 'object') throw new HttpError(400, 'Missing attendance session');
    const clientSessionId = validId(s.id, 'session');
    const incoming: unknown[] = Array.isArray(b.records) ? b.records : [];
    if (incoming.length > attendanceSyncConfig().maxBatchRecords) {
      throw new HttpError(413, 'Too many location records in one upload');
    }

    const now = Date.now();
    const sentAt = time(b.sentAt, 'upload time');
    const skew = now - sentAt;
    // Correct a substantially wrong device clock; small differences are network latency.
    const correction = Math.abs(skew) > 2 * 60 * 1000 ? skew : 0;
    const correct = (t: number) => t + correction;

    const startedAt = correct(time(s.startedAt, 'start time'));
    const requestedEnd = s.endedAt ? correct(time(s.endedAt, 'end time')) : null;
    if (startedAt > now + 5 * 60 * 1000) throw new HttpError(400, 'Attendance start time is in the future');
    if (requestedEnd !== null && requestedEnd < startedAt) {
      throw new HttpError(400, 'Punch-out time is before punch-in');
    }

    const parsed: TrackRecord[] = incoming.map((raw: any) => {
      const loc = parseLocation(raw, 'location');
      const from = correct(time(raw.from, 'location time'));
      const to = correct(time(raw.to ?? raw.from, 'location time'));
      if (to < from) throw new HttpError(400, 'Invalid location interval');
      return {
        id: validId(raw.id, 'location record'),
        from,
        to,
        ...loc,
        movement: raw.movement === 'stationary' ? 'stationary' : 'moving',
      };
    });

    const id = `${org}:${userId}:${clientSessionId}`;

    const result = await attendanceLocks.run(`user:${org}:${userId}`, async () => {
      let existing = await prisma.attendanceSession.findUnique({ where: { id } });

      if (!existing) {
        if (startedAt < now - 14 * 24 * 60 * 60 * 1000) {
          throw new HttpError(410, 'This attendance session is too old to upload');
        }
        const plan = await dayPlanFor(org, userId, istDay(startedAt));
        const start = parseLocation(s.start, 'punch-in location');
        const photo = parsePhoto(s.photo);

        const { inside, nearest } = locateIn(plan.locations, start.latitude, start.longitude);

        let rejection: string | null = null;
        if (!nearest) rejection = 'No attendance location is assigned to you for this day';
        else if (start.isMocked) rejection = 'Mock location detected at punch-in';
        else if (!inside) {
          rejection = `You were ${Math.round(nearest.d)} m outside ${nearest.l.name}. Punch in from one of your assigned locations.`;
        } else if (start.accuracy > 200) {
          rejection = `GPS accuracy at punch-in was too low (±${Math.round(start.accuracy)} m). Please try again.`;
        } else if (plan.photoRequired && !photo) {
          rejection = 'A selfie is required for punch-in';
        }

        // Close or reject sessions that overlap another session of the same user.
        if (!rejection) {
          const recent = await prisma.attendanceSession.findMany({
            where: {
              organizationId: org,
              userId,
              status: { in: ['active', 'completed'] },
              startedAt: { gte: new Date(startedAt - MAX_SESSION_MS - 24 * 60 * 60 * 1000) },
            },
            orderBy: { startedAt: 'asc' },
          });
          for (const other of recent) {
            const otherStart = other.startedAt.getTime();
            if (other.status === 'active') {
              if (otherStart <= startedAt) {
                // The previous session was left open; end it at its last recorded location.
                const end = Math.max(otherStart, Math.min(startedAt, other.calculatedUntil.getTime()));
                await prisma.attendanceSession.update({
                  where: { id: other.id },
                  data: {
                    ...compute(other, end, other.records as unknown as TrackRecord[]),
                    endedAt: new Date(end),
                    status: 'completed',
                    flags: [...new Set([...other.flags, 'closed_by_new_session'])],
                  },
                });
              } else {
                rejection = 'This punch-in overlaps another attendance session';
              }
            } else if (other.endedAt) {
              const otherEnd = other.endedAt.getTime();
              const thisEnd = requestedEnd ?? startedAt;
              if (startedAt < otherEnd && thisEnd > otherStart) {
                rejection = 'This punch-in overlaps another attendance session';
              } else if (startedAt >= otherStart && startedAt < otherEnd) {
                rejection = 'This punch-in overlaps another attendance session';
              }
            }
            if (rejection) break;
          }
        }

        const snapshot: SiteSnapshot = nearest
          ? nearest.l
          : { name: '', latitude: 0, longitude: 0, radiusMeters: 100, exitBufferMeters: 30 };

        const startRecord: TrackRecord = {
          id: 'punch-in-start',
          from: startedAt,
          to: startedAt,
          ...start,
          movement: 'stationary',
        };
        const flags: string[] = [];
        if (correction) flags.push('clock_corrected');
        if (start.accuracy > MAX_ACCURACY_METERS) flags.push('low_accuracy_punch_in');

        // Rejected attempts keep their selfie too, so admins can review them.
        const savePhoto = !!photo;
        if (photo) await saveAttendancePhoto(id, org, userId, photo);

        existing = await prisma.attendanceSession.create({
          data: {
            id,
            organizationId: org,
            userId,
            userName: req.user!.name,
            clientSessionId,
            deviceId,
            day: istDay(startedAt),
            startedAt: new Date(startedAt),
            endedAt: rejection ? new Date(startedAt) : null,
            status: rejection ? 'rejected' : 'active',
            presence: rejection ? 'unknown' : 'inside',
            rejectionReason: rejection,
            site: json(snapshot),
            plan: json(plan),
            visits: json([]),
            records: json(rejection ? [] : [startRecord]),
            segments: json([]),
            calculatedUntil: new Date(startedAt),
            lastSyncedAt: new Date(now),
            hasPhoto: savePhoto,
            flags,
          },
        });
      }

      const acknowledged = parsed.map((r) => r.id);
      if (existing.status === 'rejected') {
        return { acknowledged, session: summary(existing) };
      }

      const startMs = existing.startedAt.getTime();
      const limit = startMs + MAX_SESSION_MS;
      let endMs: number | null = existing.endedAt ? existing.endedAt.getTime() : null;
      const flags = new Set(existing.flags);

      const sessionPlan = existing.plan as unknown as DayPlan | null;
      let punchOutRejection: string | null = null;
      let endLocation: Record<string, unknown> | null = null;
      let hasEndPhoto = !!existing.hasEndPhoto;

      if (endMs === null && requestedEnd !== null) {
        const automatic = s.endReason === 'max_duration' || s.endReason === 'logout';
        if (automatic) {
          flags.add(s.endReason === 'logout' ? 'closed_by_logout' : 'max_duration');
        } else if (s.end) {
          const end = parseLocation(s.end, 'punch-out location');
          const endPhoto = parsePhoto(s.endPhoto);
          const sites = sessionPlan?.locations?.length ? sessionPlan.locations : [existing.site as unknown as SiteSnapshot];
          const { inside, nearest } = locateIn(sites, end.latitude, end.longitude);
          if (end.isMocked) punchOutRejection = 'Mock location detected at punch-out';
          else if (!inside) {
            punchOutRejection = `You were ${Math.round(nearest!.d)} m outside ${nearest!.l.name}. Punch out from one of your assigned locations.`;
          } else if (end.accuracy > 200) {
            punchOutRejection = `GPS accuracy at punch-out was too low (±${Math.round(end.accuracy)} m). Please try again.`;
          } else if (sessionPlan?.punchOutPhotoRequired && !endPhoto) {
            punchOutRejection = 'A selfie is required for punch-out';
          } else {
            endLocation = { ...end, locationId: inside.id ?? null, locationName: inside.name };
            if (endPhoto) {
              await saveAttendancePhoto(endPhotoId(id), org, userId, endPhoto);
              hasEndPhoto = true;
            }
          }
        } else {
          // Older app versions do not send a punch-out location.
          flags.add('unverified_punch_out');
        }
        if (!punchOutRejection) {
          endMs = Math.min(Math.max(startMs, requestedEnd), limit, Math.max(now, startMs));
        }
      }
      if (endMs === null && now > limit) {
        // Allow the device to finish uploading offline data before closing.
        const latest = parsed.reduce((m, r) => Math.max(m, r.to), existing.calculatedUntil.getTime());
        if (latest >= limit) {
          endMs = limit;
          flags.add('max_duration');
        }
      }

      const byId = new Map<string, TrackRecord>();
      for (const r of existing.records as unknown as TrackRecord[]) byId.set(r.id, r);
      for (const r of parsed) {
        if (byId.has(r.id)) continue;
        if (r.to < startMs) continue;
        if (r.from > now + 5 * 60 * 1000) {
          flags.add('invalid_timestamps');
          continue;
        }
        const upper = endMs ?? limit;
        if (r.from > upper) continue;
        if (byId.size >= MAX_SESSION_RECORDS) {
          flags.add('record_limit');
          continue;
        }
        byId.set(r.id, { ...r, from: Math.max(r.from, startMs), to: Math.min(r.to, upper) });
        if (r.isMocked) flags.add('mock_location');
      }
      if (correction) flags.add('clock_corrected');

      const records = [...byId.values()].sort((a, b) => a.from - b.from);
      const updated = await prisma.attendanceSession.update({
        where: { id },
        data: {
          ...compute(existing, endMs, records),
          records: json(records),
          endedAt: endMs === null ? null : new Date(endMs),
          status: endMs === null ? 'active' : 'completed',
          lastSyncedAt: new Date(now),
          flags: [...flags],
          ...(endLocation ? { endLocation: json(endLocation), hasEndPhoto } : {}),
        },
      });
      return {
        acknowledged,
        session: summary(updated),
        punchOutRejection,
        sessionPlan: sessionPlan
          ? { locations: sessionPlan.locations, punchOutPhotoRequired: !!sessionPlan.punchOutPhotoRequired }
          : { locations: [existing.site], punchOutPhotoRequired: false },
      };
    });

    const [schedule, plan] = await Promise.all([
      getDeviceSchedule(org, userId, deviceId),
      dayPlanFor(org, userId, istDay(now)),
    ]);
    res.json({ ...result, schedule, site: primarySite(plan), plan });
  }),
);

router.get(
  '/sessions',
  handle(async (req, res) => {
    const org = orgOf(req);
    const day = typeof req.query.day === 'string' && req.query.day ? validDay(req.query.day) : istDay(Date.now());
    const team = req.query.scope === 'team';
    if (team && !(await canViewTeam(req))) throw new HttpError(403, 'You do not have permission to view team attendance');

    const where: Prisma.AttendanceSessionWhereInput = { organizationId: org, day };
    if (!team) where.userId = req.user!.userId;
    else if (typeof req.query.userId === 'string' && req.query.userId) where.userId = req.query.userId;

    const sessions = await prisma.attendanceSession.findMany({
      where,
      select: SUMMARY_SELECT,
      orderBy: { startedAt: 'desc' },
      take: 500,
    });
    res.json({ day, sessions });
  }),
);

async function readableSession(req: AuthRequest) {
  const org = orgOf(req);
  const session = await prisma.attendanceSession.findUnique({ where: { id: req.params.id } });
  if (!session || session.organizationId !== org) throw new HttpError(404, 'Attendance session not found');
  if (session.userId !== req.user!.userId && !(await canViewTeam(req))) {
    throw new HttpError(403, 'You do not have permission to view this attendance');
  }
  return session;
}

router.get(
  '/sessions/:id',
  handle(async (req, res) => {
    const session = await readableSession(req);
    res.json({ session });
  }),
);

router.get(
  '/sessions/:id/photo',
  handle(async (req, res) => {
    const session = await readableSession(req);
    const photo = await readAttendancePhoto(req.query.kind === 'out' ? endPhotoId(session.id) : session.id);
    if (photo === 'expired') throw new HttpError(410, 'This photo was removed after 7 days');
    if (!photo) throw new HttpError(404, 'Photo not found');
    res.setHeader('Cache-Control', 'private, no-store');
    res.type(photo.mimeType).send(photo.body);
  }),
);

router.post(
  '/sessions/:id/close',
  handle(async (req, res) => {
    if (!canViewTeam(req)) {
      throw new HttpError(403, 'You do not have permission to close this session');
    }
    const session = await readableSession(req);
    const result = await attendanceLocks.run(`user:${session.organizationId}:${session.userId}`, async () => {
      const current = await prisma.attendanceSession.findUnique({ where: { id: session.id } });
      if (!current) throw new HttpError(404, 'Attendance session not found');
      if (current.status !== 'active') return summary(current);
      const end = current.calculatedUntil;
      const updated = await prisma.attendanceSession.update({
        where: { id: current.id },
        data: {
          ...compute(current, end.getTime(), current.records as unknown as TrackRecord[]),
          endedAt: end,
          status: 'completed',
          flags: [...new Set([...current.flags, 'closed_by_admin'])],
        },
      });
      return summary(updated);
    });
    res.json({ session: result });
  }),
);

export default router;
