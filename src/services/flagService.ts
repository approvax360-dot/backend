import prisma from '../database';

/** The priority flags the task form offers; they must exist or the choice is silently dropped. */
export const DEFAULT_FLAGS = [
  { name: 'HIGH', color: '#ef4444', order: 1 },
  { name: 'LOW', color: '#22c55e', order: 2 },
  { name: 'BLOCKED', color: '#dc2626', order: 3 },
  { name: 'CLIENT_WAIT', color: '#f59e0b', order: 4 },
  { name: 'INTERNAL_WAIT', color: '#3b82f6', order: 5 },
] as const;

const KNOWN_FLAGS = new Set<string>(['NONE', ...DEFAULT_FLAGS.map((flag) => flag.name)]);

const FLAG_ALIASES: Record<string, string> = {
  none: 'NONE',
  'no flag': 'NONE',
  'no priority': 'NONE',
  high: 'HIGH',
  'high priority': 'HIGH',
  urgent: 'HIGH',
  low: 'LOW',
  'low priority': 'LOW',
  blocked: 'BLOCKED',
  'client wait': 'CLIENT_WAIT',
  client_wait: 'CLIENT_WAIT',
  'internal wait': 'INTERNAL_WAIT',
  internal_wait: 'INTERNAL_WAIT',
};

const flagIdByName = new Map<string, string>();

/** Canonical flag key (`HIGH`, `LOW`, `NONE`, …) or the original custom name. */
export function canonicalFlagName(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && value && 'name' in (value as { name?: unknown })) {
    return canonicalFlagName((value as { name?: unknown }).name);
  }
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const raw = String(value).trim();
  if (!raw || raw.toLowerCase() === 'null') return null;
  const spaced = raw.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  const alias = FLAG_ALIASES[spaced] || FLAG_ALIASES[raw.toLowerCase()];
  if (alias) return alias;
  const underscored = raw.toUpperCase().replace(/[\s-]+/g, '_');
  if (KNOWN_FLAGS.has(underscored)) return underscored;
  return raw;
}

/** Task.priority value that matches a High / Low / None flag. Other flags leave priority empty. */
export function priorityForFlagName(flagName: string | null | undefined): string | null {
  const canonical = canonicalFlagName(flagName);
  if (canonical === 'HIGH') return 'high';
  if (canonical === 'LOW') return 'low';
  return null;
}

/** Flag shown on a task: stored flag first, then High / Low from the priority field. */
export function displayFlagName(
  flagName?: string | null,
  priority?: string | null,
): string {
  const fromFlag = canonicalFlagName(flagName);
  if (fromFlag && fromFlag !== 'NONE') return fromFlag;
  const fromPriority = canonicalFlagName(priority);
  if (fromPriority === 'HIGH' || fromPriority === 'LOW') return fromPriority;
  return 'NONE';
}

/** Creates any missing default flag. Existing flags (and their colours) are left untouched. */
export async function ensureDefaultFlags(): Promise<void> {
  for (const flag of DEFAULT_FLAGS) {
    const row = await prisma.flag.upsert({
      where: { name: flag.name },
      update: {},
      create: { ...flag },
    });
    flagIdByName.set(row.name, row.id);
  }
}

/**
 * Flag id for a name sent by the client. `null` means "no priority".
 * Default flags are created on demand; unknown names return `undefined`.
 */
export async function resolveFlagIdByName(name: unknown): Promise<string | null | undefined> {
  const canonical = canonicalFlagName(name);
  if (canonical === null || canonical === 'NONE') return null;

  const cached = flagIdByName.get(canonical);
  if (cached) return cached;

  const existing = await prisma.flag.findUnique({ where: { name: canonical }, select: { id: true } });
  if (existing) {
    flagIdByName.set(canonical, existing.id);
    return existing.id;
  }

  if (canonical !== String(name).trim()) {
    const original = await prisma.flag.findUnique({
      where: { name: String(name).trim() },
      select: { id: true, name: true },
    });
    if (original) {
      flagIdByName.set(original.name, original.id);
      flagIdByName.set(canonical, original.id);
      return original.id;
    }
  }

  const preset = DEFAULT_FLAGS.find((flag) => flag.name === canonical);
  if (!preset) return undefined;
  const created = await prisma.flag.upsert({ where: { name: canonical }, update: {}, create: { ...preset } });
  flagIdByName.set(created.name, created.id);
  return created.id;
}
