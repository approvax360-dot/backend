import prisma from '../database';

function envInt(name: string, fallback: number, min: number, max: number): number {
  const n = Number(process.env[name]);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function attendanceSyncConfig() {
  const intervalSeconds = envInt('ATTENDANCE_SYNC_INTERVAL_SECONDS', 300, 60, 3600);
  const spreadSeconds = envInt('ATTENDANCE_SYNC_SPREAD_SECONDS', intervalSeconds, 10, intervalSeconds);
  return {
    intervalSeconds,
    spreadSeconds,
    movingSampleSeconds: envInt('ATTENDANCE_MOVING_SAMPLE_SECONDS', 30, 10, 120),
    stationarySampleSeconds: envInt('ATTENDANCE_STATIONARY_SAMPLE_SECONDS', 60, 15, 120),
    maxBatchRecords: 500,
    reconnectWindowSeconds: Math.min(60, intervalSeconds),
  };
}

export class SerialLock {
  private tails = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.tails.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

export const attendanceLocks = new SerialLock();

type DeviceSlot = {
  id: string;
  slot: number;
  subSlot: number;
  lastSeenAt: number;
};

let devices: Map<string, DeviceSlot> | null = null;
const INACTIVE_MS = 14 * 24 * 60 * 60 * 1000;

async function loadDevices(): Promise<Map<string, DeviceSlot>> {
  if (devices) return devices;
  const rows = await prisma.attendanceSyncDevice.findMany();
  devices = new Map(
    rows.map((r) => [
      r.id,
      { id: r.id, slot: r.slot, subSlot: r.subSlot, lastSeenAt: r.lastSeenAt.getTime() },
    ]),
  );
  return devices;
}

/** Pick the least-used slot, and among those the one farthest from other devices. */
export function chooseSlot(existing: Array<{ slot: number }>, slotCount: number): { slot: number; subSlot: number } {
  const counts = new Array<number>(slotCount).fill(0);
  for (const d of existing) counts[((d.slot % slotCount) + slotCount) % slotCount]++;
  let min = Infinity;
  for (const c of counts) if (c < min) min = c;

  const used: number[] = [];
  for (let i = 0; i < slotCount; i++) if (counts[i] > min) used.push(i);
  if (used.length === 0) {
    // All slots have the same usage.
    for (let i = 0; i < slotCount; i++) if (counts[i] > 0) used.push(i);
  }
  if (used.length === 0) return { slot: 0, subSlot: min };

  // Distance to the nearest used slot, scanning circularly in both directions.
  const dist = new Array<number>(slotCount).fill(Infinity);
  for (const i of used) dist[i] = 0;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < slotCount; i++) {
      const prev = (i - 1 + slotCount) % slotCount;
      dist[i] = Math.min(dist[i], dist[prev] + 1);
    }
    for (let i = slotCount - 1; i >= 0; i--) {
      const next = (i + 1) % slotCount;
      dist[i] = Math.min(dist[i], dist[next] + 1);
    }
  }

  let best = -1;
  for (let i = 0; i < slotCount; i++) {
    if (counts[i] !== min) continue;
    if (best === -1 || dist[i] > dist[best]) best = i;
  }
  return { slot: best, subSlot: min };
}

export async function getDeviceSchedule(organizationId: string, userId: string, deviceId: string) {
  const cfg = attendanceSyncConfig();
  const id = `${organizationId}:${userId}:${deviceId}`;

  const device = await attendanceLocks.run('__schedule__', async () => {
    const map = await loadDevices();
    const now = Date.now();
    const found = map.get(id);
    if (found) {
      if (now - found.lastSeenAt > 24 * 60 * 60 * 1000) {
        await prisma.attendanceSyncDevice.update({ where: { id }, data: { lastSeenAt: new Date(now) } });
        found.lastSeenAt = now;
      }
      return found;
    }

    const stale = [...map.values()].filter((d) => now - d.lastSeenAt > INACTIVE_MS);
    if (stale.length) {
      await prisma.attendanceSyncDevice.deleteMany({ where: { id: { in: stale.map((d) => d.id) } } });
      for (const d of stale) map.delete(d.id);
    }

    const chosen = chooseSlot([...map.values()], cfg.spreadSeconds);
    await prisma.attendanceSyncDevice.create({
      data: { id, organizationId, userId, deviceId, slot: chosen.slot, subSlot: chosen.subSlot },
    });
    const created = { id, ...chosen, lastSeenAt: now };
    map.set(id, created);
    return created;
  });

  const now = Date.now();
  const interval = cfg.intervalSeconds * 1000;
  const spread = cfg.spreadSeconds * 1000;
  const slot = device.slot % cfg.spreadSeconds;
  // Place the spread window at the end of each cycle when it is shorter than the cycle.
  const offset = interval - spread + slot * 1000 + ((device.subSlot * 100) % 1000);
  const cycle = Math.floor(now / interval) * interval;
  let next = cycle + offset;
  // Avoid an almost immediate second upload right after the current one.
  while (next <= now + 5000) next += interval;

  return {
    slot,
    offsetMs: offset,
    serverTime: new Date(now).toISOString(),
    nextSyncAt: new Date(next).toISOString(),
    syncDelayMs: next - now,
    config: cfg,
  };
}
