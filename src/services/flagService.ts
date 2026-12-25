import prisma from '../database';

/** The priority flags the task form offers; they must exist or the choice is silently dropped. */
export const DEFAULT_FLAGS = [
  { name: 'HIGH', color: '#ef4444', order: 1 },
  { name: 'BLOCKED', color: '#dc2626', order: 2 },
  { name: 'CLIENT_WAIT', color: '#f59e0b', order: 3 },
  { name: 'INTERNAL_WAIT', color: '#3b82f6', order: 4 },
] as const;

const flagIdByName = new Map<string, string>();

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
  if (name === null || name === undefined || name === '' || name === 'NONE' || name === 'none') return null;
  if (typeof name !== 'string') return undefined;
  const cached = flagIdByName.get(name);
  if (cached) return cached;
  const existing = await prisma.flag.findUnique({ where: { name }, select: { id: true } });
  if (existing) {
    flagIdByName.set(name, existing.id);
    return existing.id;
  }
  const preset = DEFAULT_FLAGS.find((f) => f.name === name);
  if (!preset) return undefined;
  const created = await prisma.flag.upsert({ where: { name }, update: {}, create: { ...preset } });
  flagIdByName.set(name, created.id);
  return created.id;
}
