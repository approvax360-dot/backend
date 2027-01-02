import { AsyncLocalStorage } from 'async_hooks';
import { PrismaClient } from '@prisma/client';
import {
  isBoundedTaskLookup,
  isReadOperation,
  isTaskListOperation,
  readBudgetMs,
  runGuardedRead,
  runGuardedTaskScan,
  stopQueryGuardWatchdog,
} from './utils/mongoQueryGuard';

const SLOW_QUERY_MS = Number(process.env.SLOW_QUERY_MS) || 300;

/**
 * Three connection pools on the same database:
 *  - main  — user reads (lists, task detail, counts)
 *  - write — user writes (POST/PUT/PATCH/DELETE), never queued behind reads
 *  - heavy — background cache refreshes, cron jobs, executive/org-wide reports
 * Each lane can only hold its own connections, so a burst in one cannot starve
 * the others.
 */
const MAIN_POOL = Number(process.env.DB_POOL_MAIN) || 40;
const WRITE_POOL = Number(process.env.DB_POOL_WRITE) || 15;
const HEAVY_POOL = Number(process.env.DB_POOL_HEAVY) || 8;

function urlWithPool(size: number, lane: string): string | undefined {
  const raw = process.env.DATABASE_URL;
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    url.searchParams.set('maxPoolSize', String(size));
    // Prisma Mongo honors maxPoolSize, maxIdleTimeMS, serverSelectionTimeoutMS
    // and appName. socketTimeoutMS / waitQueueTimeoutMS are ignored by the
    // Prisma Mongo engine, so the real read TTL is enforced in mongoQueryGuard.
    url.searchParams.set('maxIdleTimeMS', String(Number(process.env.DB_MAX_IDLE_MS) || 60000));
    url.searchParams.set('serverSelectionTimeoutMS', String(Number(process.env.DB_SERVER_SELECTION_MS) || 5000));
    url.searchParams.set('connectTimeoutMS', String(Number(process.env.DB_CONNECT_TIMEOUT_MS) || 10000));
    url.searchParams.set('appName', `approvax-${lane}`);
    return url.toString();
  } catch {
    return raw;
  }
}

function createBaseClient(pool: number, lane: string): PrismaClient {
  const url = urlWithPool(pool, lane);
  const client = new PrismaClient({
    ...(url ? { datasources: { db: { url } } } : {}),
    log: [
      { emit: 'stdout', level: 'error' },
      // Query events are emitted so slow ones can be reported below; nothing is
      // printed for fast queries.
      { emit: 'event', level: 'query' },
    ],
  });
  /**
   * Slow-query reporter. Logs ONLY the collection, operation and duration —
   * never the query text or parameters, which can contain user data.
   */
  (client as any).$on('query', (e: { query: string; duration: number }) => {
    if (e.duration < SLOW_QUERY_MS) return;
    const match = /db\.(\w+)\.(\w+)/.exec(e.query);
    const collection = match?.[1] ?? 'unknown';
    const operation = match?.[2] ?? 'unknown';
    console.warn(`[slow-query] ${e.duration}ms ${collection}.${operation}${lane === 'main' ? '' : ` (${lane})`}`);
  });
  return client;
}

/**
 * Base client (un-extended). Used internally by the auto-organizationId
 * extension to resolve a parent task's tenant without re-triggering the
 * extension (which would recurse).
 */
const basePrisma = createBaseClient(MAIN_POOL, 'main');
const writeBasePrisma = createBaseClient(WRITE_POOL, 'write');
const heavyBasePrisma = createBaseClient(HEAVY_POOL, 'heavy');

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

/**
 * Snagger generates one task per snag (tens of thousands per project). Those
 * rows must not weigh down task lists, buckets, counts or dashboards, so every
 * list/count query on Task excludes `source: 'snag'` unless the caller targets
 * specific ids or filters on `source` itself. Lookups by id still work, so a
 * snag task opened from a notification or from Snagger loads normally.
 */
export const NOT_SNAG_TASK = {
  OR: [{ source: { isSet: false } }, { source: null }, { source: { not: 'snag' } }],
};

function excludeSnagTasks(args: any): any {
  const where = args?.where;
  if (where && typeof where === 'object' && ('id' in where || 'source' in where)) return args;
  return { ...(args ?? {}), where: where ? { AND: [where, NOT_SNAG_TASK] } : NOT_SNAG_TASK };
}

const TASK_READ_OPS = ['findMany', 'findFirst', 'findUnique', 'count', 'groupBy', 'aggregate'] as const;

function currentReadBudgetMs(): number {
  return readBudgetMs(poolLane.getStore());
}

async function runTaskOperation(operation: string, args: any, query: (args: any) => Promise<any>) {
  const nextArgs = isTaskListOperation(operation) ? excludeSnagTasks(args) : args;
  const execute = () => query(nextArgs);
  if (!isReadOperation(operation)) return execute();
  const budgetMs = currentReadBudgetMs();
  if (isTaskListOperation(operation) && !isBoundedTaskLookup(nextArgs)) {
    return runGuardedTaskScan(execute, budgetMs, poolLane.getStore());
  }
  return runGuardedRead(execute, budgetMs);
}

const taskListOps = Object.fromEntries(
  TASK_READ_OPS.map((op) => [
    op,
    async ({ args, query }: any) => runTaskOperation(op, args, query),
  ]),
);

/**
 * Legacy rows (Nov 2025) store Task `_id` / TaskApprover `taskId` as BSON ObjectId while
 * the schema uses String ids. Mongo-side relation filters still match them, but Prisma then
 * resolves the `task` relation by string, gets null, and throws "Field task is required to
 * return data, got null" — failing the whole query (morning mail, org-wide approvals).
 *
 * For TaskApprover reads that pull in `task`, the relation is loaded separately by id and
 * rows whose task cannot be loaded are skipped. Such tasks are unreachable through Prisma
 * anywhere in the app, so nobody can act on those approvals.
 */
async function findApproversSkippingUnloadableTasks({ args, query }: any) {
  const include = args?.include;
  const select = args?.select;
  const taskArg = include?.task ?? select?.task;
  if (!taskArg) return query(args);

  const nextArgs = { ...args };
  let dropTaskId = false;
  if (include?.task) {
    const { task: _t, ...rest } = include;
    nextArgs.include = Object.keys(rest).length ? rest : undefined;
  } else {
    const { task: _t, ...rest } = select;
    dropTaskId = !rest.taskId;
    nextArgs.select = { ...rest, taskId: true };
  }

  const rows: any[] = await query(nextArgs);
  if (!rows.length) return rows;

  const taskIds = [...new Set(rows.map((r) => r.taskId).filter((id) => typeof id === 'string'))];
  const shape = taskArg === true ? {} : { ...taskArg };
  if (shape.select) shape.select = { ...shape.select, id: true };
  const tasks: any[] = await basePrisma.task.findMany({ ...shape, where: { id: { in: taskIds } } } as any);
  const byId = new Map(tasks.map((t) => [t.id, t]));

  const out: any[] = [];
  for (const row of rows) {
    const task = byId.get(row.taskId);
    if (!task) continue;
    row.task = task;
    if (dropTaskId) delete row.taskId;
    out.push(row);
  }
  return out;
}

function extendClient(client: PrismaClient): PrismaClient {
  return client.$extends({
    name: 'autoOrganizationId',
    query: {
      ...queryExtension,
      task: taskListOps,
      taskApprover: {
        ...(queryExtension as any).taskApprover,
        findMany: (params: any) =>
          runGuardedRead(() => findApproversSkippingUnloadableTasks(params), currentReadBudgetMs()),
      },
      $allModels: {
        async $allOperations({ model, operation, args, query }: any) {
          // Model-specific handlers run first. Task reads and TaskApprover
          // findMany are already guarded there, so this only retries other reads
          // after the watchdog stops a long query.
          if (model === 'Task' || (model === 'TaskApprover' && operation === 'findMany')) {
            return query(args);
          }
          if (!isReadOperation(operation)) return query(args);
          return runGuardedRead(() => query(args), currentReadBudgetMs());
        },
      },
    } as any,
  }) as unknown as PrismaClient;
}

const mainClient = extendClient(basePrisma);
const writeClient = extendClient(writeBasePrisma);
const heavyClient = extendClient(heavyBasePrisma);

type PoolLane = 'heavy' | 'write';
const poolLane = new AsyncLocalStorage<PoolLane>();

/** Everything awaited inside `fn` (including timers it starts) queries through the heavy pool. */
export function runOnHeavyPool<T>(fn: () => T): T {
  return poolLane.run('heavy', fn);
}

/** Same as runOnHeavyPool, for the write pool. */
export function runOnWritePool<T>(fn: () => T): T {
  return poolLane.run('write', fn);
}

const prisma = new Proxy(mainClient, {
  get(_target, prop) {
    const lane = poolLane.getStore();
    const client: any = lane === 'heavy' ? heavyClient : lane === 'write' ? writeClient : mainClient;
    const value = client[prop];
    return typeof value === 'function' ? value.bind(client) : value;
  },
}) as PrismaClient;

export default prisma;

// Graceful shutdown
process.on('beforeExit', async () => {
  await stopQueryGuardWatchdog();
  await Promise.all([basePrisma.$disconnect(), writeBasePrisma.$disconnect(), heavyBasePrisma.$disconnect()]);
});
