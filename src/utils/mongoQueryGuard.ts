import { AsyncLocalStorage } from 'async_hooks';
import { PrismaClient } from '@prisma/client';
import type { NextFunction, Request, Response } from 'express';

/**
 * Read-query guard.
 *
 * Production task list/count reads are Prisma `tasks.aggregate` operations.
 * They previously had no TTL, so a slow scan could run for many minutes, fill
 * the main pool, and stall every other request. This module:
 *  - caps concurrent unbounded task scans so 100 users cannot fill the pool
 *  - kills read operations that exceed a time budget
 *  - keeps the HTTP request open, then retries a stopped read once
 *  - turns a failed retry into HTTP 503 so clients can retry cleanly
 */

export type QueryGuardCode = 'QUERY_TIMEOUT' | 'QUERY_BUSY';

export class QueryGuardError extends Error {
  readonly code: QueryGuardCode;
  readonly httpStatus = 503;
  readonly retryAfterSec: number;
  readonly retryable: boolean;
  readonly stillRunning: boolean;

  constructor(code: QueryGuardCode, message: string, stillRunning = false) {
    super(message);
    this.name = 'QueryGuardError';
    this.code = code;
    this.stillRunning = stillRunning;
    this.retryable = !stillRunning;
    this.retryAfterSec = stillRunning ? 2 : 1;
  }
}

type GuardStore = { failure: QueryGuardError | null };
const guardContext = new AsyncLocalStorage<GuardStore>();

const READ_OPS = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'findUnique',
  'findUniqueOrThrow',
  'count',
  'aggregate',
  'groupBy',
]);

const TASK_LIST_OPS = new Set(['findMany', 'findFirst', 'count', 'groupBy', 'aggregate']);

const SKIP_COMMANDS = new Set([
  'currentOp',
  'killOp',
  'killCursors',
  'ping',
  'hello',
  'ismaster',
  'isMaster',
  'buildInfo',
  'connectionStatus',
  'endSessions',
  'whatsmyuri',
  'saslStart',
  'saslContinue',
  'serverStatus',
  'listDatabases',
  'listCollections',
  'listIndexes',
  'collStats',
  'dbStats',
  'hostInfo',
  'getLog',
  'connPoolStats',
]);

const READ_COMMANDS = new Set(['aggregate', 'find', 'count', 'distinct', 'query', 'getMore']);

type GuardStats = {
  enabled: boolean;
  killed: number;
  retries: number;
  busyRejects: number;
  lastKillAt: string | null;
  watchdog: 'off' | 'starting' | 'ready' | 'unavailable';
  watchdogDetail: string | null;
  killUnauthorized: boolean;
  mainKillMs: number;
  heavyKillMs: number;
  mainHttpBudgetMs: number;
  heavyHttpBudgetMs: number;
  taskScanConcurrency: number;
  heavyTaskScanConcurrency: number;
};

const stats: GuardStats = {
  enabled: queryGuardEnabled(),
  killed: 0,
  retries: 0,
  busyRejects: 0,
  lastKillAt: null,
  watchdog: 'off',
  watchdogDetail: null,
  killUnauthorized: false,
  mainKillMs: mainKillMs(),
  heavyKillMs: heavyKillMs(),
  mainHttpBudgetMs: httpBudgetMs(),
  heavyHttpBudgetMs: httpBudgetMs('heavy'),
  taskScanConcurrency: taskScanConcurrency(),
  heavyTaskScanConcurrency: heavyTaskScanConcurrency(),
};

function queryGuardEnabled(): boolean {
  return String(process.env.DB_QUERY_GUARD || 'on').trim().toLowerCase() !== 'off';
}

function envMs(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function mainKillMs(): number {
  return envMs('DB_READ_MAX_MS', 10000);
}

function heavyKillMs(): number {
  return envMs('DB_HEAVY_READ_MAX_MS', 18000);
}

function readGraceMs(): number {
  return envMs('DB_READ_GRACE_MS', 2000);
}

function httpBudgetMs(lane?: string): number {
  return (lane === 'heavy' ? heavyKillMs() : mainKillMs()) + readGraceMs();
}

function taskScanConcurrency(): number {
  const n = Number(process.env.DB_TASK_SCAN_CONCURRENCY);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 8;
}

function heavyTaskScanConcurrency(): number {
  const n = Number(process.env.DB_HEAVY_TASK_SCAN_CONCURRENCY);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 2;
}

function taskScanWaitMs(): number {
  return envMs('DB_TASK_SCAN_WAIT_MS', 10000);
}

/** HTTP wait budget: Mongo kill time plus a short grace so the kill can land. */
export function readBudgetMs(lane?: string): number {
  return httpBudgetMs(lane);
}

export function isReadOperation(operation: string): boolean {
  return READ_OPS.has(operation);
}

export function isTaskListOperation(operation: string): boolean {
  return TASK_LIST_OPS.has(operation);
}

/** Id lookups and small `$in` page hydrations are bounded and skip the scan cap. */
export function isBoundedTaskLookup(args: any): boolean {
  const id = args?.where?.id;
  if (typeof id === 'string' && id.length > 0) return true;
  if (!id || typeof id !== 'object') return false;
  if (typeof id.equals === 'string' && id.equals.length > 0) return true;
  if (Array.isArray(id.in) && id.in.length > 0 && id.in.length <= 200) return true;
  return false;
}

export function isRetryableQueryError(err: any): boolean {
  if (!err) return false;
  if (err instanceof QueryGuardError) return err.retryable;
  const code = err.code ?? err.errorCode ?? err?.meta?.code;
  if (code === 50 || code === '50' || code === 'P2024') return true;
  if (code === 11600 || code === 11601 || code === 262 || code === 6 || code === 89 || code === 91) {
    return true;
  }
  const msg = String(err.message || err).toLowerCase();
  return (
    msg.includes('exceeded time limit') ||
    msg.includes('interrupted') ||
    msg.includes('socket timeout') ||
    msg.includes('timed out') ||
    msg.includes('wait queue') ||
    msg.includes('connection pool') ||
    msg.includes('server selection')
  );
}

function recordFailure(err: QueryGuardError): void {
  const store = guardContext.getStore();
  if (store) store.failure = err;
}

function toGuardError(err: any): QueryGuardError {
  if (err instanceof QueryGuardError) return err;
  const msg = String(err?.message || err || '');
  const busy =
    err?.code === 'P2024' ||
    /wait queue|connection pool|semaphore/i.test(msg);
  return new QueryGuardError(
    busy ? 'QUERY_BUSY' : 'QUERY_TIMEOUT',
    busy
      ? 'Database is busy. Retry the request.'
      : 'Database read exceeded its time limit and was stopped.',
  );
}

class Semaphore {
  private active = 0;
  private waiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(private readonly max: number) {}

  get inUse(): number {
    return this.active;
  }

  async acquire(waitMs: number): Promise<void> {
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(waiter.timer);
          // Slot is handed off from the finishing caller; active stays the same.
          resolve();
        },
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          stats.busyRejects += 1;
          reject(new QueryGuardError('QUERY_BUSY', 'Too many task list queries are already running.'));
        }, waitMs),
      };
      this.waiters.push(waiter);
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      next.resolve();
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }
}

export const taskScanGate = new Semaphore(taskScanConcurrency());
export const heavyTaskScanGate = new Semaphore(heavyTaskScanConcurrency());

function scanGateForLane(lane?: string): Semaphore {
  return lane === 'heavy' ? heavyTaskScanGate : taskScanGate;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function runUntilSettledOrBudget<T>(fn: () => Promise<T>, budgetMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let settled = false;
  const work = fn().then(
    (value) => {
      settled = true;
      return value;
    },
    (err) => {
      settled = true;
      throw err;
    },
  );
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          if (settled) return;
          reject(
            new QueryGuardError(
              'QUERY_TIMEOUT',
              'Database read exceeded its time limit.',
              true,
            ),
          );
        }, budgetMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    // If the HTTP budget expired first, keep the original promise observed so a
    // later Mongo completion cannot become an unhandled rejection. The scan
    // semaphore stays held until that original read actually finishes.
    if (!settled) void work.catch(() => undefined);
  }
}

async function runOneReadAttempt<T>(fn: () => Promise<T>, budgetMs: number): Promise<T> {
  return runUntilSettledOrBudget(fn, budgetMs);
}

export async function runGuardedRead<T>(fn: () => Promise<T>, budgetMs = httpBudgetMs()): Promise<T> {
  if (!queryGuardEnabled()) return fn();
  try {
    return await runOneReadAttempt(fn, budgetMs);
  } catch (err) {
    // If the Mongo read is still alive, retrying would start a second copy and
    // make the pool worse. Keep the original request failed until that read ends.
    if (err instanceof QueryGuardError && err.stillRunning) {
      recordFailure(err);
      throw err;
    }
    if (!isRetryableQueryError(err)) throw err;
    stats.retries += 1;
    await sleep(250);
    try {
      return await runOneReadAttempt(fn, budgetMs);
    } catch (retryErr) {
      if (retryErr instanceof QueryGuardError && retryErr.stillRunning) {
        recordFailure(retryErr);
        throw retryErr;
      }
      if (!isRetryableQueryError(retryErr)) throw retryErr;
      const guarded = toGuardError(retryErr);
      recordFailure(guarded);
      throw guarded;
    }
  }
}

export async function runGuardedTaskScan<T>(
  fn: () => Promise<T>,
  budgetMs = httpBudgetMs(),
  lane?: string,
): Promise<T> {
  if (!queryGuardEnabled()) return fn();
  const gate = scanGateForLane(lane);
  const works: Array<Promise<unknown>> = [];
  const trackedFn = () => {
    const work = fn();
    works.push(work);
    return work;
  };
  try {
    await gate.acquire(taskScanWaitMs());
    try {
      return await runGuardedRead(trackedFn, budgetMs);
    } finally {
      // Return the HTTP result as soon as the budget/retry finishes, but keep
      // the scan slot until every Mongo read started by this request settles.
      void Promise.allSettled(works).finally(() => gate.release());
    }
  } catch (err) {
    if (err instanceof QueryGuardError) recordFailure(err);
    throw err;
  }
}

export function queryGuardResponseMiddleware(req: Request, res: Response, next: NextFunction): void {
  guardContext.run({ failure: null }, () => {
    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      const failure = guardContext.getStore()?.failure;
      if (failure && res.statusCode >= 500) {
        res.statusCode = failure.httpStatus;
        res.setHeader('Retry-After', String(failure.retryAfterSec));
        return originalJson({
          error: 'Server is busy. Retrying the request.',
          code: failure.code,
          retryAfter: failure.retryAfterSec,
          stillRunning: failure.stillRunning,
        });
      }
      return originalJson(body);
    }) as Response['json'];
    next();
  });
}

export function getQueryGuardStats(): GuardStats & {
  taskScansInUse: number;
  heavyTaskScansInUse: number;
} {
  return {
    ...stats,
    enabled: queryGuardEnabled(),
    mainKillMs: mainKillMs(),
    heavyKillMs: heavyKillMs(),
    mainHttpBudgetMs: httpBudgetMs(),
    heavyHttpBudgetMs: httpBudgetMs('heavy'),
    taskScanConcurrency: taskScanConcurrency(),
    heavyTaskScanConcurrency: heavyTaskScanConcurrency(),
    taskScansInUse: taskScanGate.inUse,
    heavyTaskScansInUse: heavyTaskScanGate.inUse,
  };
}

function databaseNameFromUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const name = decodeURIComponent(url.pathname.replace(/^\//, '')).split('/')[0];
    return name || null;
  } catch {
    return null;
  }
}

function urlForGuardClient(admin: boolean): string | undefined {
  const raw = process.env.DATABASE_URL;
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (admin) url.pathname = '/admin';
    url.searchParams.set('maxPoolSize', '1');
    url.searchParams.set('waitQueueTimeoutMS', '3000');
    url.searchParams.set('socketTimeoutMS', '8000');
    url.searchParams.set('serverSelectionTimeoutMS', '5000');
    url.searchParams.set('appName', 'approvax-guard');
    return url.toString();
  } catch {
    return raw;
  }
}

function commandName(op: any): string {
  const cmd = op?.command;
  if (!cmd || typeof cmd !== 'object') return String(op?.op || '');
  const keys = Object.keys(cmd).filter((k) => !k.startsWith('$') && k !== 'comment' && k !== 'lsid');
  return keys[0] || String(op?.op || '');
}

function appNameOf(op: any): string {
  return String(op?.appName || op?.clientMetadata?.application?.name || '');
}

function isOurReadOp(op: any, dbName: string | null): boolean {
  const ns = String(op?.ns || '');
  if (dbName) {
    if (!ns || (!ns.startsWith(`${dbName}.`) && ns !== dbName)) return false;
  }
  const name = commandName(op);
  if (SKIP_COMMANDS.has(name)) return false;
  if (READ_COMMANDS.has(name)) return true;
  return op?.op === 'query';
}

function killBudgetSeconds(op: any): number {
  const app = appNameOf(op);
  const ms = app.includes('heavy') ? heavyKillMs() : mainKillMs();
  return Math.max(1, Math.ceil(ms / 1000));
}

function normalizeOpId(opid: unknown): string | number | null {
  if (typeof opid === 'number' || typeof opid === 'string') return opid;
  if (opid && typeof opid === 'object' && '$numberLong' in (opid as any)) {
    return String((opid as any).$numberLong);
  }
  return null;
}

let guardClient: PrismaClient | null = null;
let watchdogTimer: NodeJS.Timeout | null = null;
let watchdogBusy = false;

async function getGuardClient(): Promise<PrismaClient> {
  if (guardClient) return guardClient;
  const adminUrl = urlForGuardClient(true);
  const client = new PrismaClient({
    ...(adminUrl ? { datasources: { db: { url: adminUrl } } } : {}),
    log: [{ emit: 'stdout', level: 'error' }],
  });
  try {
    await client.$runCommandRaw({ currentOp: 1, active: true });
    guardClient = client;
    return client;
  } catch (adminErr: any) {
    await client.$disconnect().catch(() => undefined);
    const appUrl = urlForGuardClient(false);
    const fallback = new PrismaClient({
      ...(appUrl ? { datasources: { db: { url: appUrl } } } : {}),
      log: [{ emit: 'stdout', level: 'error' }],
    });
    try {
      await fallback.$runCommandRaw({ currentOp: 1, active: true });
      guardClient = fallback;
      return fallback;
    } catch (appErr: any) {
      await fallback.$disconnect().catch(() => undefined);
      const detail = String(appErr?.message || adminErr?.message || 'currentOp unavailable');
      throw new Error(detail);
    }
  }
}

async function killLongReads(): Promise<void> {
  if (!queryGuardEnabled() || watchdogBusy) return;
  watchdogBusy = true;
  try {
    const client = guardClient ?? (await getGuardClient());
    const dbName = databaseNameFromUrl(process.env.DATABASE_URL);
    const result: any = await client.$runCommandRaw({
      currentOp: 1,
      active: true,
    });
    const ops: any[] = Array.isArray(result?.inprog) ? result.inprog : [];
    let killed = 0;
    for (const op of ops) {
      const app = appNameOf(op);
      if (app.includes('guard')) continue;
      if (!isOurReadOp(op, dbName)) continue;
      const running = Number(op?.secs_running || 0);
      if (running < killBudgetSeconds(op)) continue;
      const opid = normalizeOpId(op?.opid);
      if (opid == null) continue;
      if (stats.killUnauthorized) continue;
      try {
        await client.$runCommandRaw({ killOp: 1, op: opid });
        killed += 1;
      } catch (killErr: any) {
        const msg = String(killErr?.message || killErr);
        if (/unauthorized|not authorized|code 13/i.test(msg)) {
          stats.killUnauthorized = true;
          stats.watchdogDetail = 'killOp unauthorized';
          console.warn('[query-guard] killOp unauthorized; client budget and scan cap still apply');
          break;
        }
        console.warn(`[query-guard] kill failed: ${msg}`);
      }
    }
    if (killed > 0) {
      stats.killed += killed;
      stats.lastKillAt = new Date().toISOString();
      console.warn(`[query-guard] stopped ${killed} read operation(s) over the time budget`);
    }
  } catch (err: any) {
    stats.watchdog = 'unavailable';
    stats.watchdogDetail = String(err?.message || err);
    console.warn(`[query-guard] watchdog check failed: ${stats.watchdogDetail}`);
  } finally {
    watchdogBusy = false;
  }
}

export function startQueryGuardWatchdog(): void {
  stats.enabled = queryGuardEnabled();
  if (!queryGuardEnabled()) {
    stats.watchdog = 'off';
    console.log('[query-guard] disabled');
    return;
  }
  if (watchdogTimer) return;
  stats.watchdog = 'starting';
  console.log(
    `[query-guard] kill main=${mainKillMs()}ms heavy=${heavyKillMs()}ms http main=${httpBudgetMs()}ms heavy=${httpBudgetMs('heavy')}ms scans main=${taskScanConcurrency()} heavy=${heavyTaskScanConcurrency()}`,
  );
  void getGuardClient()
    .then(() => {
      stats.watchdog = 'ready';
      stats.watchdogDetail = null;
      console.log('[query-guard] watchdog ready');
    })
    .catch((err: any) => {
      stats.watchdog = 'unavailable';
      stats.watchdogDetail = String(err?.message || err);
      console.warn(`[query-guard] watchdog unavailable: ${stats.watchdogDetail}`);
    });
  watchdogTimer = setInterval(() => {
    void killLongReads();
  }, 1000);
  if (typeof watchdogTimer.unref === 'function') watchdogTimer.unref();
}

export async function stopQueryGuardWatchdog(): Promise<void> {
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }
  if (guardClient) {
    await guardClient.$disconnect().catch(() => undefined);
    guardClient = null;
  }
}
