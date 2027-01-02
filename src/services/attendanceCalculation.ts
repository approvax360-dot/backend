import { boundaryDistance, BoundaryFn, SiteSnapshot } from './attendanceGeo';

export { distanceMeters } from './attendanceGeo';
export type { SiteSnapshot } from './attendanceGeo';

export type Presence = 'inside' | 'outside' | 'unknown';

export interface TrackRecord {
  id: string;
  from: number;
  to: number;
  latitude: number;
  longitude: number;
  accuracy: number;
  movement: 'moving' | 'stationary';
  isMocked: boolean;
}

export interface AttendanceSegment {
  state: Presence;
  from: string;
  to: string;
  durationSeconds: number;
  locationId?: string;
  locationName?: string;
  travel?: boolean;
}

export const MAX_ACCURACY_METERS = 100;
export const GAP_MS = 3 * 60 * 1000;
const UNCERTAIN_LIMIT_MS = 5 * 60 * 1000;
export const MAX_SESSION_MS = 16 * 60 * 60 * 1000;

type Reading = 'inside' | 'outside' | 'boundary' | 'uncertain';

interface Fence {
  site: SiteSnapshot;
  distance: BoundaryFn;
}

function classifyOne(r: TrackRecord, f: Fence): { reading: Reading; d: number } {
  const d = f.distance(r.latitude, r.longitude);
  const exit = f.site.exitBufferMeters;
  if (r.accuracy > MAX_ACCURACY_METERS) {
    if (d + r.accuracy <= 0) return { reading: 'inside', d };
    if (d - r.accuracy > exit) return { reading: 'outside', d };
    return { reading: 'uncertain', d };
  }
  if (d <= 0) return { reading: 'inside', d };
  if (d > exit) return { reading: 'outside', d };
  return { reading: 'boundary', d };
}

function classify(r: TrackRecord, fences: Fence[], current: number): { reading: Reading; fence: number } {
  if (r.isMocked || fences.length === 0) return { reading: 'uncertain', fence: -1 };
  let inside = -1;
  let boundary = -1;
  let uncertain = false;
  for (let i = 0; i < fences.length; i++) {
    const { reading } = classifyOne(r, fences[i]);
    if (reading === 'inside') {
      // Overlapping locations: stay on the current one, otherwise prefer the smaller.
      if (inside === -1 || i === current || (inside !== current && fences[i].site.radiusMeters < fences[inside].site.radiusMeters)) {
        inside = i;
      }
    } else if (reading === 'boundary') {
      if (boundary === -1 || i === current) boundary = i;
    } else if (reading === 'uncertain') {
      uncertain = true;
    }
  }
  if (inside !== -1) return { reading: 'inside', fence: inside };
  if (boundary !== -1) return { reading: 'boundary', fence: boundary };
  if (uncertain) return { reading: 'uncertain', fence: -1 };
  return { reading: 'outside', fence: -1 };
}

export function istDay(ms: number): string {
  return new Date(ms + 330 * 60 * 1000).toISOString().slice(0, 10);
}

/** Recomputes the whole session so late or repeated uploads always give the same result. */
export function calculateAttendance(
  startedAt: number,
  endedAt: number | null,
  records: TrackRecord[],
  siteOrSites: SiteSnapshot | SiteSnapshot[],
) {
  const sites = Array.isArray(siteOrSites) ? siteOrSites : [siteOrSites];
  const fences: Fence[] = sites.map((site) => ({ site, distance: boundaryDistance(site) }));

  const observations: Array<{ t: number; r: TrackRecord; held?: boolean }> = [];
  for (const r of records) {
    observations.push({ t: r.from, r });
    // The end of a stationary interval continues the same reading.
    const end = endedAt !== null ? Math.min(r.to, endedAt) : r.to;
    if (end > r.from) observations.push({ t: end, r, held: true });
  }
  observations.sort((a, b) => a.t - b.t);

  let fence = 0;
  if (fences.length > 1 && observations.length) {
    const first = classify(observations[0].r, fences, -1);
    if (first.fence >= 0) fence = first.fence;
  }

  type Raw = { state: Presence; fence: number; from: number; to: number };
  const raw: Raw[] = [];
  let state = 'inside' as Presence;
  let segmentStart = startedAt;
  let lastSeen = startedAt;
  let lastReliable = startedAt;
  let pending: { state: 'inside' | 'outside'; fence: number; at: number; count: number } | null = null;

  const change = (next: Presence, at: number, nextFence = -1) => {
    const target = next === 'inside' ? nextFence : -1;
    const currentFence = state === 'inside' ? fence : -1;
    if (next === state && target === currentFence) return;
    const time = Math.max(segmentStart, at);
    if (time > segmentStart) raw.push({ state, fence: currentFence, from: segmentStart, to: time });
    state = next;
    if (next === 'inside') fence = nextFence;
    segmentStart = time;
  };

  for (const { t, r, held } of observations) {
    if (t < startedAt) continue;
    if (endedAt !== null && t > endedAt) break;

    if (!held && t - lastSeen > GAP_MS) {
      change('unknown', lastSeen);
      pending = null;
    }
    lastSeen = t;

    const c = classify(r, fences, state === 'inside' ? fence : -1);
    const reading = c.reading;
    if (reading === 'uncertain') {
      if (t - lastReliable > UNCERTAIN_LIMIT_MS) {
        change('unknown', Math.max(lastReliable, segmentStart));
        pending = null;
      }
      continue;
    }
    lastReliable = t;

    if (reading === 'boundary') {
      pending = null;
      continue;
    }
    if (state === 'unknown') {
      change(reading, t, c.fence);
      pending = null;
      continue;
    }
    if (reading === state && (reading !== 'inside' || c.fence === fence)) {
      pending = null;
      continue;
    }
    if (pending && pending.state === reading && pending.fence === c.fence) pending.count++;
    else pending = { state: reading, fence: c.fence, at: t, count: 1 };

    if (pending.count >= 2) {
      change(reading, pending.at, c.fence);
      pending = null;
    }
  }

  let finish = lastSeen;
  if (endedAt !== null) {
    finish = Math.max(startedAt, endedAt);
    if (finish - lastSeen > GAP_MS) change('unknown', lastSeen);
  }
  if (finish > segmentStart) {
    raw.push({ state, fence: state === 'inside' ? fence : -1, from: segmentStart, to: finish });
  }

  const merged: Raw[] = [];
  for (const s of raw) {
    const prev = merged[merged.length - 1];
    if (prev && prev.state === s.state && prev.fence === s.fence && prev.to === s.from) prev.to = s.to;
    else merged.push({ ...s });
  }

  const totals: Record<Presence, number> = { inside: 0, outside: 0, unknown: 0 };
  for (const s of merged) totals[s.state] += s.to - s.from;

  const segments: AttendanceSegment[] = merged.map((s, i) => {
    const seg: AttendanceSegment = {
      state: s.state,
      from: new Date(s.from).toISOString(),
      to: new Date(s.to).toISOString(),
      durationSeconds: Math.round((s.to - s.from) / 1000),
    };
    const loc = s.fence >= 0 ? sites[s.fence] : undefined;
    if (loc?.id) {
      seg.locationId = loc.id;
      seg.locationName = loc.name;
    }
    if (s.state === 'outside') {
      const before = merged[i - 1];
      const after = merged[i + 1];
      if (before?.state === 'inside' && after?.state === 'inside' && before.fence !== after.fence) {
        seg.travel = true;
      }
    }
    return seg;
  });

  return {
    segments,
    presence: state,
    insideSeconds: Math.round(totals.inside / 1000),
    outsideSeconds: Math.round(totals.outside / 1000),
    unknownSeconds: Math.round(totals.unknown / 1000),
    calculatedUntil: new Date(finish),
  };
}
