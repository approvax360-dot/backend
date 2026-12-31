import { AttendanceSegment } from './attendanceCalculation';
import { SiteSnapshot } from './attendanceGeo';

export type PlanMode = 'any' | 'all' | 'sequence';
export type ScheduleType = 'always' | 'once' | 'weekly';

export interface PlanStop {
  locationId: string;
  startTime: string | null; // HH:MM IST
  endTime: string | null;
  minStayMinutes: number;
  strictWindow: boolean;
}

export interface PlanDef {
  id: string;
  name: string;
  enabled: boolean;
  mode: PlanMode;
  scheduleType: ScheduleType;
  startDate: string | null;
  endDate: string | null;
  weekdays: number[];
  skipDates: string[];
  groupIds: string[];
  userIds: string[];
  allUsers: boolean;
  replaceGroupPlans: boolean;
  stops: PlanStop[];
}

export interface LocationDef extends SiteSnapshot {
  id: string;
  enabled: boolean;
  photoRequired: boolean;
  punchOutPhotoRequired?: boolean;
  isDefault: boolean;
}

export interface GroupDef {
  id: string;
  name: string;
  memberIds: string[];
}

export interface ResolvedPlan {
  id: string;
  name: string;
  mode: PlanMode;
  source: 'individual' | 'group' | 'organization' | 'default';
  stops: Array<PlanStop & { locationName: string }>;
}

export interface DayPlan {
  day: string;
  plans: ResolvedPlan[];
  locations: SiteSnapshot[];
  photoRequired: boolean;
  punchOutPhotoRequired?: boolean;
}

export type VisitStatus = 'pending' | 'visited' | 'late' | 'short' | 'missed' | 'out_of_order' | 'unverified' | 'optional';

export interface VisitResult {
  planId: string;
  planName: string;
  mode: PlanMode;
  order: number;
  locationId: string;
  locationName: string;
  startTime: string | null;
  endTime: string | null;
  minStayMinutes: number;
  status: VisitStatus;
  arrivedAt: string | null;
  leftAt: string | null;
  stayedSeconds: number;
}

const LATE_GRACE_MS = 10 * 60 * 1000;

export function istTime(day: string, hhmm: string): number {
  return Date.parse(`${day}T${hhmm}:00+05:30`);
}

export function planRunsOn(plan: PlanDef, day: string): boolean {
  if (!plan.enabled) return false;
  if (plan.skipDates.includes(day)) return false;
  if (plan.scheduleType === 'once') return plan.startDate === day;
  if (plan.startDate && day < plan.startDate) return false;
  if (plan.endDate && day > plan.endDate) return false;
  if (plan.scheduleType === 'weekly') {
    return plan.weekdays.includes(new Date(`${day}T00:00:00Z`).getUTCDay());
  }
  return true;
}

function snapshot(l: LocationDef): SiteSnapshot {
  const s: SiteSnapshot = {
    id: l.id,
    name: l.name,
    latitude: l.latitude,
    longitude: l.longitude,
    radiusMeters: l.radiusMeters,
    exitBufferMeters: l.exitBufferMeters,
    shape: l.shape ?? 'circle',
  };
  if (s.shape === 'polygon') s.polygon = l.polygon ?? [];
  return s;
}

export function resolveDayPlan(
  userId: string,
  day: string,
  locations: LocationDef[],
  groups: GroupDef[],
  plans: PlanDef[],
): DayPlan {
  const active = new Map(locations.filter((l) => l.enabled).map((l) => [l.id, l]));
  const myGroups = new Set(groups.filter((g) => g.memberIds.includes(userId)).map((g) => g.id));

  let chosen: Array<{ plan: PlanDef; source: ResolvedPlan['source'] }> = [];
  for (const plan of plans) {
    if (!planRunsOn(plan, day)) continue;
    if (!plan.stops.some((s) => active.has(s.locationId))) continue;
    if (plan.userIds.includes(userId)) chosen.push({ plan, source: 'individual' });
    else if (plan.groupIds.some((g) => myGroups.has(g))) chosen.push({ plan, source: 'group' });
    else if (plan.allUsers) chosen.push({ plan, source: 'organization' });
  }
  if (chosen.some((c) => c.source === 'individual' && c.plan.replaceGroupPlans)) {
    chosen = chosen.filter((c) => c.source === 'individual');
  }

  let resolved: ResolvedPlan[] = chosen.map(({ plan, source }) => ({
    id: plan.id,
    name: plan.name,
    mode: plan.mode,
    source,
    stops: plan.stops
      .filter((s) => active.has(s.locationId))
      .map((s) => ({ ...s, locationName: active.get(s.locationId)!.name })),
  }));

  if (resolved.length === 0) {
    const defaults = [...active.values()].filter((l) => l.isDefault);
    if (defaults.length) {
      resolved = [
        {
          id: 'default',
          name: 'Default locations',
          mode: 'any',
          source: 'default',
          stops: defaults.map((l) => ({
            locationId: l.id,
            locationName: l.name,
            startTime: null,
            endTime: null,
            minStayMinutes: 0,
            strictWindow: false,
          })),
        },
      ];
    }
  }

  const ids = [...new Set(resolved.flatMap((p) => p.stops.map((s) => s.locationId)))];
  const used = ids.map((id) => active.get(id)!);
  return {
    day,
    plans: resolved,
    locations: used.map(snapshot),
    photoRequired: used.some((l) => l.photoRequired),
    punchOutPhotoRequired: used.some((l) => l.punchOutPhotoRequired),
  };
}

type Span = { from: number; to: number };

/** Compares the calculated timeline with the stops planned for the day. */
export function evaluateVisits(
  dayPlan: DayPlan,
  segments: AttendanceSegment[],
  startedAt: number,
  until: number,
  finished: boolean,
): VisitResult[] {
  const byLocation = new Map<string, Span[]>();
  const unknown: Span[] = [];
  for (const s of segments) {
    const span = { from: Date.parse(s.from), to: Date.parse(s.to) };
    if (s.state === 'unknown') unknown.push(span);
    if (s.state === 'inside' && s.locationId) {
      const list = byLocation.get(s.locationId) ?? [];
      list.push(span);
      byLocation.set(s.locationId, list);
    }
  }

  const results: VisitResult[] = [];
  for (const plan of dayPlan.plans) {
    const planResults: VisitResult[] = [];
    const lastUse = new Map<string, number>();

    plan.stops.forEach((stop, index) => {
      const start = stop.startTime ? istTime(dayPlan.day, stop.startTime) : null;
      const end = stop.endTime ? istTime(dayPlan.day, stop.endTime) : null;
      let spans = byLocation.get(stop.locationId) ?? [];

      // A location repeated in one plan uses the next separate visit.
      const previous = lastUse.get(stop.locationId);
      if (previous !== undefined) spans = spans.filter((s) => s.from >= previous);

      if (stop.strictWindow && (start !== null || end !== null)) {
        const lo = start ?? -Infinity;
        const hi = end ?? Infinity;
        spans = spans
          .map((s) => ({ from: Math.max(s.from, lo), to: Math.min(s.to, hi) }))
          .filter((s) => s.to > s.from);
      } else if (start !== null && plan.stops.filter((s) => s.locationId === stop.locationId).length > 1) {
        spans = spans.filter((s) => s.to >= start - LATE_GRACE_MS);
      }

      if (spans.length && plan.stops.slice(index + 1).some((s) => s.locationId === stop.locationId)) {
        const next = plan.stops.slice(index + 1).find((s) => s.locationId === stop.locationId)!;
        const cutoff = next.startTime ? istTime(dayPlan.day, next.startTime) : null;
        spans = cutoff !== null ? spans.filter((s) => s.from < cutoff) : spans.slice(0, 1);
      }

      const stayed = spans.reduce((sum, s) => sum + (s.to - s.from), 0);
      const arrived = spans.length ? spans[0].from : null;
      const left = spans.length ? spans[spans.length - 1].to : null;
      if (left !== null) lastUse.set(stop.locationId, left);
      const minStay = stop.minStayMinutes * 60 * 1000;
      const windowOver = end !== null && until >= end;
      const over = finished || windowOver;

      let status: VisitStatus;
      if (arrived !== null) {
        if (stayed < minStay) {
          const stillThere = !finished && left !== null && left >= until;
          status = stillThere && !windowOver ? 'pending' : 'short';
        } else if (start !== null && arrived > start + LATE_GRACE_MS) {
          status = 'late';
        } else if (start === null && end !== null && arrived > end) {
          status = 'late';
        } else {
          status = 'visited';
        }
      } else if (!over) {
        status = 'pending';
      } else {
        const lo = Math.max(startedAt, start ?? startedAt);
        const hi = Math.min(until, end ?? until);
        const missing = unknown.reduce((sum, s) => sum + Math.max(0, Math.min(s.to, hi) - Math.max(s.from, lo)), 0);
        status = hi > lo && missing >= Math.max(5 * 60 * 1000, (hi - lo) / 2) ? 'unverified' : 'missed';
      }

      planResults.push({
        planId: plan.id,
        planName: plan.name,
        mode: plan.mode,
        order: index + 1,
        locationId: stop.locationId,
        locationName: stop.locationName,
        startTime: stop.startTime,
        endTime: stop.endTime,
        minStayMinutes: stop.minStayMinutes,
        status,
        arrivedAt: arrived === null ? null : new Date(arrived).toISOString(),
        leftAt: left === null ? null : new Date(left).toISOString(),
        stayedSeconds: Math.round(stayed / 1000),
      });
    });

    if (plan.mode === 'any') {
      const done = planResults.some((r) => r.status === 'visited' || r.status === 'late');
      for (const r of planResults) {
        if (r.arrivedAt === null && (done || planResults.length > 1 && !finished)) r.status = 'optional';
      }
    }

    if (plan.mode === 'sequence') {
      planResults.forEach((r, i) => {
        if (!r.arrivedAt) return;
        const earlierLater = planResults.slice(0, i).some((p) => p.arrivedAt && p.arrivedAt > r.arrivedAt!);
        const skippedEarlier = planResults.slice(0, i).some((p) => !p.arrivedAt);
        if (earlierLater || skippedEarlier) r.status = 'out_of_order';
      });
    }

    results.push(...planResults);
  }
  return results;
}
