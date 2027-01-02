import { calculateAttendance, TrackRecord } from '../attendanceCalculation';
import { boundaryDistance, describePolygon } from '../attendanceGeo';
import { evaluateVisits, istTime, LocationDef, PlanDef, planRunsOn, resolveDayPlan } from '../attendancePlans';

const day = '2026-12-28'; // Monday
const at = (hhmm: string) => istTime(day, hhmm);

const loc = (id: string, latitude: number, extra: Partial<LocationDef> = {}): LocationDef => ({
  id,
  name: id,
  latitude,
  longitude: 73.85,
  radiusMeters: 100,
  exitBufferMeters: 30,
  shape: 'circle',
  enabled: true,
  photoRequired: false,
  isDefault: false,
  ...extra,
});

const A = loc('A', 18.5);
const B = loc('B', 18.52);
const C = loc('C', 18.54);

const stop = (locationId: string, startTime: string | null = null, endTime: string | null = null, minStayMinutes = 0) => ({
  locationId,
  startTime,
  endTime,
  minStayMinutes,
  strictWindow: false,
});

const plan = (id: string, extra: Partial<PlanDef> = {}): PlanDef => ({
  id,
  name: id,
  enabled: true,
  mode: 'all',
  scheduleType: 'always',
  startDate: null,
  endDate: null,
  weekdays: [],
  skipDates: [],
  groupIds: [],
  userIds: [],
  allUsers: false,
  replaceGroupPlans: false,
  stops: [stop('A')],
  ...extra,
});

const rec = (l: { latitude: number; longitude: number }, from: string, to: string): TrackRecord => ({
  id: `${from}-${to}`,
  from: at(from),
  to: at(to),
  latitude: l.latitude,
  longitude: l.longitude,
  accuracy: 10,
  movement: 'stationary',
  isMocked: false,
});

describe('attendance geometry', () => {
  const square = [
    { latitude: 18.499, longitude: 73.849 },
    { latitude: 18.499, longitude: 73.851 },
    { latitude: 18.501, longitude: 73.851 },
    { latitude: 18.501, longitude: 73.849 },
  ];

  it('measures distance inside and outside a polygon', () => {
    const site = { ...loc('P', 18.5), ...describePolygon(square), shape: 'polygon' as const, polygon: square };
    const d = boundaryDistance(site);
    expect(d(18.5, 73.85)).toBeLessThan(0);
    expect(d(18.502, 73.85)).toBeGreaterThan(100);
  });

  it('rejects crossing polygons', () => {
    expect(() => describePolygon([square[0], square[2], square[1], square[3]])).toThrow();
  });
});

describe('visit plans', () => {
  const groups = [{ id: 'g', name: 'Team', memberIds: ['u1'] }];

  it('honours weekly, one-time and skipped dates', () => {
    expect(planRunsOn(plan('w', { scheduleType: 'weekly', weekdays: [1] }), day)).toBe(true);
    expect(planRunsOn(plan('w', { scheduleType: 'weekly', weekdays: [2] }), day)).toBe(false);
    expect(planRunsOn(plan('o', { scheduleType: 'once', startDate: day }), day)).toBe(true);
    expect(planRunsOn(plan('s', { skipDates: [day] }), day)).toBe(false);
  });

  it('combines group and individual plans and supports replacement', () => {
    const g = plan('g1', { groupIds: ['g'] });
    const i = plan('i1', { userIds: ['u1'], stops: [stop('B')] });
    expect(resolveDayPlan('u1', day, [A, B], groups, [g, i]).locations).toHaveLength(2);
    const r = resolveDayPlan('u1', day, [A, B], groups, [g, { ...i, replaceGroupPlans: true }]);
    expect(r.plans.map((p) => p.id)).toEqual(['i1']);
  });

  it('falls back to default locations', () => {
    const r = resolveDayPlan('u2', day, [{ ...A, isDefault: true }, B], groups, [plan('g1', { groupIds: ['g'] })]);
    expect(r.plans[0].source).toBe('default');
    expect(r.locations.map((l) => l.id)).toEqual(['A']);
  });

  it('evaluates a sequence of visits', () => {
    const p = plan('seq', {
      userIds: ['u1'],
      mode: 'sequence',
      stops: [stop('A', '09:00', '10:00', 30), stop('B', '10:30', '11:30', 30), stop('C', '12:00', '13:00')],
    });
    const dp = resolveDayPlan('u1', day, [A, B, C], [], [p]);
    const road = { latitude: 18.51, longitude: 73.85 };
    const records = [
      rec(A, '09:00', '10:00'),
      rec(road, '10:02', '10:48'),
      rec(B, '10:50', '11:30'),
      rec(road, '11:32', '13:10'),
    ];
    const calc = calculateAttendance(at('09:00'), at('13:10'), records, dp.locations);
    expect(calc.segments.map((s) => s.locationId ?? s.state)).toEqual(['A', 'outside', 'B', 'outside']);
    expect(calc.segments[1].travel).toBe(true);
    const visits = evaluateVisits(dp, calc.segments, at('09:00'), at('13:10'), true);
    expect(visits.map((v) => v.status)).toEqual(['visited', 'late', 'missed']);
  });

  it('flags out-of-order and short visits', () => {
    const p = plan('seq', { userIds: ['u1'], mode: 'sequence', stops: [stop('A'), stop('B', null, null, 30)] });
    const dp = resolveDayPlan('u1', day, [A, B], [], [p]);
    const road = { latitude: 18.51, longitude: 73.85 };
    const records = [rec(B, '09:00', '09:10'), rec(road, '09:12', '09:20'), rec(A, '09:22', '10:00')];
    const calc = calculateAttendance(at('09:00'), at('10:00'), records, dp.locations);
    const visits = evaluateVisits(dp, calc.segments, at('09:00'), at('10:00'), true);
    expect(visits.map((v) => v.status)).toEqual(['visited', 'out_of_order']);

    const all = resolveDayPlan('u1', day, [A, B], [], [{ ...p, mode: 'all' }]);
    expect(evaluateVisits(all, calc.segments, at('09:00'), at('10:00'), true)[1].status).toBe('short');
  });
});
