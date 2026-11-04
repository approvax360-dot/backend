import prisma from '../database';
import { cache, buildCacheKey } from '../utils/cacheProvider';
import {
  DEFAULT_MOMENTUM_CONFIG,
  DEFAULT_MOMENTUM_POINTS,
  MOMENTUM_POINT_KEYS,
  MOMENTUM_POINT_MAX,
  MOMENTUM_POINT_MIN,
  MomentumConfig,
  MomentumConfigPatch,
  MomentumEngineVersion,
  MomentumPointKey,
  MomentumPoints,
} from './momentumConfigTypes';

const CACHE_NS = 'momentum-config';
const CACHE_TTL_MS = 30 * 1000;

const configCacheKey = (organizationId: string) =>
  buildCacheKey(CACHE_NS, organizationId);

export class MomentumConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MomentumConfigValidationError';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampPoint(value: number, key: string): number {
  if (!Number.isFinite(value)) {
    throw new MomentumConfigValidationError(`points.${key} must be a finite number`);
  }
  if (value < MOMENTUM_POINT_MIN || value > MOMENTUM_POINT_MAX) {
    throw new MomentumConfigValidationError(
      `points.${key} must be between ${MOMENTUM_POINT_MIN} and ${MOMENTUM_POINT_MAX}`
    );
  }
  // Store as number; prefer integers for admin UX but allow .5 if ever needed — reject non-integers for clarity.
  if (!Number.isInteger(value)) {
    throw new MomentumConfigValidationError(`points.${key} must be an integer`);
  }
  return value;
}

function parseEngineVersion(value: unknown): MomentumEngineVersion {
  if (value === 'legacy' || value === 'v2') return value;
  throw new MomentumConfigValidationError('engineVersion must be "legacy" or "v2"');
}

function parseTimezone(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new MomentumConfigValidationError('timezone must be a non-empty IANA timezone string');
  }
  const tz = value.trim();
  try {
    // Throws RangeError for invalid IANA zones in modern Node.
    Intl.DateTimeFormat(undefined, { timeZone: tz });
  } catch {
    throw new MomentumConfigValidationError(`Invalid timezone: ${tz}`);
  }
  return tz;
}

function parsePositiveHours(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new MomentumConfigValidationError(`${field} must be a positive number`);
  }
  return value;
}

function mergePoints(base: MomentumPoints, patch?: Partial<MomentumPoints>): MomentumPoints {
  const next = { ...base };
  if (!patch) return next;
  for (const key of MOMENTUM_POINT_KEYS) {
    if (patch[key] === undefined) continue;
    next[key] = clampPoint(Number(patch[key]), key);
  }
  // Reject unknown keys so typos do not silently drop.
  for (const key of Object.keys(patch)) {
    if (!(MOMENTUM_POINT_KEYS as readonly string[]).includes(key)) {
      throw new MomentumConfigValidationError(`Unknown points key: ${key}`);
    }
  }
  return next;
}

/** Deep-merge a stored/partial config onto defaults. Invalid stored values fall back per-field. */
export function normalizeMomentumConfig(raw: unknown): MomentumConfig {
  const base: MomentumConfig = {
    ...DEFAULT_MOMENTUM_CONFIG,
    points: { ...DEFAULT_MOMENTUM_POINTS },
  };
  if (!isPlainObject(raw)) return base;

  const out: MomentumConfig = { ...base };

  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;

  if (raw.engineVersion === 'legacy' || raw.engineVersion === 'v2') {
    out.engineVersion = raw.engineVersion;
  }

  if (typeof raw.timezone === 'string' && raw.timezone.trim()) {
    try {
      out.timezone = parseTimezone(raw.timezone);
    } catch {
      // keep default
    }
  }

  if (typeof raw.approvalSlaHours === 'number' && raw.approvalSlaHours > 0) {
    out.approvalSlaHours = raw.approvalSlaHours;
  }
  if (typeof raw.earlyThresholdHours === 'number' && raw.earlyThresholdHours > 0) {
    out.earlyThresholdHours = raw.earlyThresholdHours;
  }
  if (typeof raw.dailyFloorEnabled === 'boolean') out.dailyFloorEnabled = raw.dailyFloorEnabled;
  if (typeof raw.teamVisibilityEnabled === 'boolean') {
    out.teamVisibilityEnabled = raw.teamVisibilityEnabled;
  }
  if (typeof raw.slaAwardsEnabled === 'boolean') out.slaAwardsEnabled = raw.slaAwardsEnabled;

  if (isPlainObject(raw.points)) {
    const points = { ...DEFAULT_MOMENTUM_POINTS };
    for (const key of MOMENTUM_POINT_KEYS) {
      const v = raw.points[key];
      if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v)) {
        if (v >= MOMENTUM_POINT_MIN && v <= MOMENTUM_POINT_MAX) {
          points[key] = v;
        }
      }
    }
    out.points = points;
  }

  return out;
}

/** Strict validation for admin writes — throws MomentumConfigValidationError. */
export function validateMomentumConfigPatch(patch: unknown): MomentumConfigPatch {
  if (!isPlainObject(patch)) {
    throw new MomentumConfigValidationError('Config body must be an object');
  }

  const result: MomentumConfigPatch = {};

  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') {
      throw new MomentumConfigValidationError('enabled must be a boolean');
    }
    result.enabled = patch.enabled;
  }

  if (patch.engineVersion !== undefined) {
    result.engineVersion = parseEngineVersion(patch.engineVersion);
  }

  if (patch.timezone !== undefined) {
    result.timezone = parseTimezone(patch.timezone);
  }

  if (patch.approvalSlaHours !== undefined) {
    result.approvalSlaHours = parsePositiveHours(patch.approvalSlaHours, 'approvalSlaHours');
  }

  if (patch.earlyThresholdHours !== undefined) {
    result.earlyThresholdHours = parsePositiveHours(
      patch.earlyThresholdHours,
      'earlyThresholdHours'
    );
  }

  if (patch.dailyFloorEnabled !== undefined) {
    if (typeof patch.dailyFloorEnabled !== 'boolean') {
      throw new MomentumConfigValidationError('dailyFloorEnabled must be a boolean');
    }
    result.dailyFloorEnabled = patch.dailyFloorEnabled;
  }

  if (patch.teamVisibilityEnabled !== undefined) {
    if (typeof patch.teamVisibilityEnabled !== 'boolean') {
      throw new MomentumConfigValidationError('teamVisibilityEnabled must be a boolean');
    }
    result.teamVisibilityEnabled = patch.teamVisibilityEnabled;
  }

  if (patch.slaAwardsEnabled !== undefined) {
    if (typeof patch.slaAwardsEnabled !== 'boolean') {
      throw new MomentumConfigValidationError('slaAwardsEnabled must be a boolean');
    }
    result.slaAwardsEnabled = patch.slaAwardsEnabled;
  }

  if (patch.points !== undefined) {
    if (!isPlainObject(patch.points)) {
      throw new MomentumConfigValidationError('points must be an object');
    }
    result.points = {};
    for (const [key, value] of Object.entries(patch.points)) {
      if (!(MOMENTUM_POINT_KEYS as readonly string[]).includes(key)) {
        throw new MomentumConfigValidationError(`Unknown points key: ${key}`);
      }
      (result.points as Partial<MomentumPoints>)[key as MomentumPointKey] = clampPoint(
        Number(value),
        key
      );
    }
  }

  return result;
}

function applyPatch(current: MomentumConfig, patch: MomentumConfigPatch): MomentumConfig {
  return {
    enabled: patch.enabled ?? current.enabled,
    engineVersion: patch.engineVersion ?? current.engineVersion,
    timezone: patch.timezone ?? current.timezone,
    approvalSlaHours: patch.approvalSlaHours ?? current.approvalSlaHours,
    earlyThresholdHours: patch.earlyThresholdHours ?? current.earlyThresholdHours,
    dailyFloorEnabled: patch.dailyFloorEnabled ?? current.dailyFloorEnabled,
    teamVisibilityEnabled: patch.teamVisibilityEnabled ?? current.teamVisibilityEnabled,
    slaAwardsEnabled: patch.slaAwardsEnabled ?? current.slaAwardsEnabled,
    points: mergePoints(current.points, patch.points),
  };
}

export function invalidateMomentumConfigCache(organizationId: string): void {
  cache.delete(configCacheKey(organizationId));
}

async function readStoredConfig(organizationId: string): Promise<MomentumConfig | null> {
  if (!prisma.momentumConfigRevision) return null;

  const latest = await prisma.momentumConfigRevision.findFirst({
    where: { organizationId },
    orderBy: { version: 'desc' },
  });
  if (!latest) return null;

  try {
    return normalizeMomentumConfig(JSON.parse(latest.config));
  } catch {
    return normalizeMomentumConfig(null);
  }
}

/**
 * Resolve effective Momentum config for an organization.
 * Always returns a full config (defaults if none stored). Never leaks across orgs.
 */
export async function getMomentumConfig(organizationId: string): Promise<MomentumConfig> {
  if (!organizationId) {
    return normalizeMomentumConfig(null);
  }

  const cacheKey = configCacheKey(organizationId);
  const cached = cache.get<MomentumConfig>(cacheKey);
  if (cached) return cached;

  try {
    const stored = await readStoredConfig(organizationId);
    const config = stored ?? normalizeMomentumConfig(null);
    cache.set(cacheKey, config, CACHE_TTL_MS);
    return config;
  } catch (error: any) {
    console.warn('[MomentumConfig] Failed to load config; using defaults:', {
      organizationId,
      message: error?.message,
      code: error?.code,
    });
    return normalizeMomentumConfig(null);
  }
}

/**
 * True only when org has explicitly enabled Momentum and selected the v2 engine.
 * PR A never activates this for new installs (defaults are disabled + legacy).
 */
export async function isMomentumV2Active(organizationId: string | null | undefined): Promise<boolean> {
  if (!organizationId) return false;
  const config = await getMomentumConfig(organizationId);
  return config.enabled === true && config.engineVersion === 'v2';
}

export async function getPointWeight(
  organizationId: string,
  key: MomentumPointKey
): Promise<number> {
  const config = await getMomentumConfig(organizationId);
  return config.points[key] ?? 0;
}

type SaveOptions = {
  organizationId: string;
  changedById?: string | null;
  note?: string | null;
  patch?: MomentumConfigPatch;
  /** When true, replace with defaults instead of patching. */
  reset?: boolean;
};

export async function saveMomentumConfig(options: SaveOptions): Promise<{
  config: MomentumConfig;
  version: number;
}> {
  const { organizationId, changedById, note, patch, reset } = options;
  if (!organizationId) {
    throw new MomentumConfigValidationError('organizationId is required');
  }
  if (!prisma.momentumConfigRevision) {
    throw new Error('MomentumConfigRevision model unavailable. Run: npx prisma generate');
  }

  const current = (await readStoredConfig(organizationId)) ?? normalizeMomentumConfig(null);
  const next = reset
    ? normalizeMomentumConfig(null)
    : applyPatch(current, patch ?? {});

  const latest = await prisma.momentumConfigRevision.findFirst({
    where: { organizationId },
    orderBy: { version: 'desc' },
    select: { version: true },
  });
  const version = (latest?.version ?? 0) + 1;

  await prisma.momentumConfigRevision.create({
    data: {
      organizationId,
      version,
      config: JSON.stringify(next),
      changedById: changedById ?? null,
      note: note ?? (reset ? 'Reset to defaults' : 'Configuration updated'),
    },
  });

  invalidateMomentumConfigCache(organizationId);
  cache.set(configCacheKey(organizationId), next, CACHE_TTL_MS);

  return { config: next, version };
}

export async function listMomentumConfigHistory(
  organizationId: string,
  limit = 20
): Promise<
  Array<{
    id: string;
    version: number;
    config: MomentumConfig;
    note: string | null;
    changedById: string | null;
    changedByName: string | null;
    createdAt: Date;
  }>
> {
  if (!prisma.momentumConfigRevision) return [];

  const rows = await prisma.momentumConfigRevision.findMany({
    where: { organizationId },
    orderBy: { version: 'desc' },
    take: Math.min(Math.max(limit, 1), 100),
    include: {
      changedBy: { select: { id: true, name: true } },
    },
  });

  return rows.map((row) => ({
    id: row.id,
    version: row.version,
    config: normalizeMomentumConfig(safeParseJson(row.config)),
    note: row.note,
    changedById: row.changedById,
    changedByName: row.changedBy?.name ?? null,
    createdAt: row.createdAt,
  }));
}

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function getDefaultMomentumConfig(): MomentumConfig {
  return normalizeMomentumConfig(null);
}
