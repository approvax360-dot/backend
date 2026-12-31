export interface GeoPoint {
  latitude: number;
  longitude: number;
}

export interface SiteSnapshot {
  id?: string;
  name: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  exitBufferMeters: number;
  shape?: 'circle' | 'polygon';
  polygon?: GeoPoint[];
}

export function distanceMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

export const MAX_POLYGON_POINTS = 100;

type XY = { x: number; y: number };

function projector(origin: GeoPoint) {
  const mPerLat = 111320;
  const mPerLng = 111320 * Math.cos((origin.latitude * Math.PI) / 180);
  return (p: GeoPoint): XY => ({
    x: (p.longitude - origin.longitude) * mPerLng,
    y: (p.latitude - origin.latitude) * mPerLat,
  });
}

function insidePolygon(p: XY, poly: XY[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

function segmentDistance(p: XY, a: XY, b: XY): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = dx * dx + dy * dy;
  const t = len === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function crosses(a: XY, b: XY, c: XY, d: XY): boolean {
  const o = (p: XY, q: XY, r: XY) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  return o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0;
}

export function isPolygon(site: SiteSnapshot): boolean {
  return site.shape === 'polygon' && Array.isArray(site.polygon) && site.polygon.length >= 3;
}

/** Validates a polygon and returns its centre and enclosing radius. */
export function describePolygon(points: GeoPoint[]): { latitude: number; longitude: number; radiusMeters: number } {
  if (points.length < 3) throw new Error('A polygon needs at least 3 points');
  if (points.length > MAX_POLYGON_POINTS) throw new Error(`A polygon can have at most ${MAX_POLYGON_POINTS} points`);
  const latitude = points.reduce((s, p) => s + p.latitude, 0) / points.length;
  const longitude = points.reduce((s, p) => s + p.longitude, 0) / points.length;
  const project = projector({ latitude, longitude });
  const poly = points.map(project);
  for (let i = 0; i < poly.length; i++) {
    for (let j = i + 2; j < poly.length; j++) {
      if (i === 0 && j === poly.length - 1) continue;
      if (crosses(poly[i], poly[(i + 1) % poly.length], poly[j], poly[(j + 1) % poly.length])) {
        throw new Error('The polygon edges cross each other. Redraw the points in order around the site.');
      }
    }
  }
  let area = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    area += a.x * b.y - b.x * a.y;
  }
  if (Math.abs(area / 2) < 100) throw new Error('The polygon is too small');
  const radius = Math.max(...poly.map((p) => Math.hypot(p.x, p.y)));
  if (radius > 50000) throw new Error('The polygon is too large (maximum 50 km from its centre)');
  return { latitude, longitude, radiusMeters: Math.max(1, Math.ceil(radius)) };
}

export type BoundaryFn = (latitude: number, longitude: number) => number;

/** Finds the location containing a point, or the nearest one. */
export function locateIn(sites: SiteSnapshot[], latitude: number, longitude: number) {
  const ranked = sites
    .map((l) => ({ l, d: boundaryDistance(l)(latitude, longitude) }))
    .sort((x, y) => x.d - y.d);
  const inside = ranked.filter((x) => x.d <= 0).sort((x, y) => x.l.radiusMeters - y.l.radiusMeters)[0];
  return { inside: inside?.l ?? null, nearest: inside ?? ranked[0] ?? null };
}

/** Returns a function giving metres outside the boundary; zero or negative means inside. */
export function boundaryDistance(site: SiteSnapshot): BoundaryFn {
  if (!isPolygon(site)) {
    return (lat, lng) => distanceMeters(lat, lng, site.latitude, site.longitude) - site.radiusMeters;
  }
  const project = projector(site);
  const poly = site.polygon!.map(project);
  return (lat, lng) => {
    const p = project({ latitude: lat, longitude: lng });
    let edge = Infinity;
    for (let i = 0; i < poly.length; i++) {
      edge = Math.min(edge, segmentDistance(p, poly[i], poly[(i + 1) % poly.length]));
    }
    return insidePolygon(p, poly) ? -edge : edge;
  };
}
