import { PrismaClient } from '@prisma/client';

/**
 * Base client (un-extended). Used internally by the auto-organizationId
 * extension to resolve a parent task's tenant without re-triggering the
 * extension (which would recurse).
 */
const basePrisma = new PrismaClient({
  log: ['error'], // Only log errors, disable query logging
});

/**
 * Track B dual-write safety net.
 *
 * Every task-child row is tenant-owned and MUST carry organizationId
 * (DATA_ACCESS_STANDARDS §2.3). The primary task-create paths set it explicitly,
 * but these child rows are created from ~60 call sites across controllers,
 * services and cron jobs. Rather than stamp each site by hand (and miss future
 * ones), this extension inherits organizationId from the parent task on create
 * whenever the caller did not provide it.
 *
 * Rules:
 *  - If `organizationId` is explicitly present on the data (even null), it is
 *    respected — explicit dual-writes win.
 *  - Otherwise, if a `taskId` is present, the parent task's organizationId is
 *    looked up (fast indexed _id read) and applied.
 */
const TASK_CHILD_MODELS = [
  'comment',
  'taskApprover',
  'taskActivity',
  'attachment',
  'checklistItem',
  'reminderAcknowledgment',
  'reminderInstance',
] as const;

const taskOrgCache = new Map<string, { org: string | null; at: number }>();
const TASK_ORG_TTL_MS = 30 * 1000;

async function resolveOrgForTaskId(taskId: string): Promise<string | null> {
  const cached = taskOrgCache.get(taskId);
  if (cached && Date.now() - cached.at < TASK_ORG_TTL_MS) {
    return cached.org;
  }
  const task = await basePrisma.task.findUnique({
    where: { id: taskId },
    select: { organizationId: true },
  });
  const org = task?.organizationId ?? null;
  taskOrgCache.set(taskId, { org, at: Date.now() });
  return org;
}

async function fillOrgOnData(data: any): Promise<void> {
  if (!data || typeof data !== 'object') return;
  // Respect explicit values (including an explicit null from a dual-write).
  if ('organizationId' in data && data.organizationId !== undefined) return;
  const taskId = data.taskId;
  if (!taskId || typeof taskId !== 'string') return;
  data.organizationId = await resolveOrgForTaskId(taskId);
}

async function fillOrgOnCreate(args: any): Promise<void> {
  await fillOrgOnData(args?.data);
}

async function fillOrgOnCreateMany(args: any): Promise<void> {
  const data = args?.data;
  if (!data) return;
  const items = Array.isArray(data) ? data : [data];
  const needing = items.filter(
    (it) => it && typeof it === 'object' && !('organizationId' in it && it.organizationId !== undefined) && typeof it.taskId === 'string',
  );
  if (needing.length === 0) return;
  const taskIds = [...new Set(needing.map((it) => it.taskId as string))];
  const tasks = await basePrisma.task.findMany({
    where: { id: { in: taskIds } },
    select: { id: true, organizationId: true },
  });
  const orgByTask = new Map(tasks.map((t) => [t.id, t.organizationId ?? null]));
  for (const it of needing) {
    it.organizationId = orgByTask.get(it.taskId) ?? null;
  }
}

const queryExtension = Object.fromEntries(
  TASK_CHILD_MODELS.map((model) => [
    model,
    {
      async create({ args, query }: any) {
        await fillOrgOnCreate(args);
        return query(args);
      },
      async createMany({ args, query }: any) {
        await fillOrgOnCreateMany(args);
        return query(args);
      },
    },
  ]),
);

const prisma = basePrisma.$extends({
  name: 'autoOrganizationId',
  query: queryExtension as any,
}) as unknown as PrismaClient;

export default prisma;

// Graceful shutdown
process.on('beforeExit', async () => {
  await basePrisma.$disconnect();
});
