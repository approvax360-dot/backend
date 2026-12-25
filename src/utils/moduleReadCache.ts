/**
 * Shared module read cache — Plan A (hit) + Plan B (cold miss → DB → store).
 *
 * Policy:
 * - TTL = 7 days from write / last slide
 * - Sliding reset only in the last hour before expiry, after ≥2 hits in that window
 * - Bounded LRU eviction
 * - Singleflight coalesce for identical in-flight keys
 * - Stale-while-refresh: entries marked stale keep being served instantly while a
 *   bounded background queue reloads them (high lane before low lane), so a write
 *   never sends every reader to the DB at once
 * - JSONL tracker (non-hit outcomes only): logs/module-read-cache.log
 *
 * Keys MUST include organizationId (and userId when access differs per user).
 * Use buildCacheKey() from cacheProvider.
 */

import fs from 'fs';
import path from 'path';

import { buildCacheKey } from './cacheProvider';
import { runOnHeavyPool } from '../database';

/** 7 days. */
export const MODULE_READ_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Last hour of the TTL — sliding window. */
export const MODULE_READ_SLIDE_WINDOW_MS = 60 * 60 * 1000;
/** Hits required inside the slide window before TTL is reset. */
export const MODULE_READ_SLIDE_MIN_HITS = 2;
/** Max entries across all tab namespaces. */
export const MODULE_READ_MAX_ENTRIES = 8_000;
/** Background reloads running at once — the cap that keeps write fan-out from bursting the DB. */
export const MODULE_READ_BG_CONCURRENCY = Number(process.env.CACHE_BG_CONCURRENCY) || 2;
/** Entries idle longer than this are not proactively reloaded (and drop their producer). */
const ACTIVE_WINDOW_MS = 30 * 60 * 1000;

type CacheOutcome =
  | 'hit'
  | 'miss'
  | 'coalesce'
  | 'slide'
  | 'invalidate'
  | 'evict'
  | 'expire'
  | 'stale'
  | 'refresh';

export type RefreshLane = 'high' | 'low';

interface CacheEntry {
  value: unknown;
  expiresAt: number;
  bornAt: number;
  slideWindowHits: number;
  ttlMs: number;
  /** Served as-is but due for a background reload. */
  stale: boolean;
  /** How to reload this entry; kept only while the entry is in active use. */
  producer?: () => Promise<unknown>;
  lastAccessAt: number;
}

interface RefreshJob {
  producer: () => Promise<unknown>;
  ttlMs: number;
}

export interface ModuleReadCacheStats {
  size: number;
  hits: number;
  misses: number;
  slides: number;
  evictions: number;
  coalesces: number;
  staleServes: number;
  refreshes: number;
  queued: number;
  refreshing: number;
}

export class ModuleReadCache {
  private store = new Map<string, CacheEntry>();
  private inflight = new Map<string, Promise<unknown>>();
  private readonly logPath: string;
  private cleanupTimer: NodeJS.Timeout | null = null;

  hits = 0;
  misses = 0;
  slides = 0;
  evictions = 0;
  coalesces = 0;
  staleServes = 0;
  refreshes = 0;

  constructor(
    private readonly ttlMs: number = MODULE_READ_TTL_MS,
    private readonly slideWindowMs: number = MODULE_READ_SLIDE_WINDOW_MS,
    private readonly slideMinHits: number = MODULE_READ_SLIDE_MIN_HITS,
    private readonly maxEntries: number = MODULE_READ_MAX_ENTRIES,
    logFileName: string = 'module-read-cache.log',
    consoleTag: string = 'module-cache',
    private readonly bgConcurrency: number = MODULE_READ_BG_CONCURRENCY,
  ) {
    this.logPath = path.join(process.cwd(), 'logs', logFileName);
    this.consoleTag = consoleTag;
    this.ensureLogDir();
    this.cleanupTimer = setInterval(() => this.sweepExpired(), 15 * 60 * 1000);
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref();
    }
  }

  private readonly consoleTag: string;

  getStats(): ModuleReadCacheStats {
    return {
      size: this.store.size,
      hits: this.hits,
      misses: this.misses,
      slides: this.slides,
      evictions: this.evictions,
      coalesces: this.coalesces,
      staleServes: this.staleServes,
      refreshes: this.refreshes,
      queued: this.queues.high.size + this.queues.low.size,
      refreshing: this.running,
    };
  }

  /**
   * Cache-first read. `ttlMs` overrides the 7-day default for data that also
   * changes outside HTTP writes (cron, notifications) and so needs a safety expiry.
   *
   * fresh hit → value · stale hit → value now + background reload ·
   * in-flight → join it · miss → one DB load shared by every concurrent caller.
   */
  async getOrLoad<T>(
    key: string,
    producer: () => Promise<T>,
    meta?: { route?: string; orgId?: string | null },
    ttlMs?: number,
  ): Promise<T> {
    const hit = this.get<T>(key);
    if (hit !== undefined) {
      const entry = this.store.get(key);
      if (entry) entry.producer = producer;
      this.track('hit', key, meta);
      return hit;
    }

    const staleEntry = this.store.get(key);
    if (staleEntry?.stale && Date.now() < staleEntry.expiresAt) {
      staleEntry.lastAccessAt = Date.now();
      staleEntry.producer = producer;
      this.staleServes++;
      this.track('stale', key, meta);
      this.enqueueRefresh(key, producer, ttlMs ?? staleEntry.ttlMs, 'low');
      return staleEntry.value as T;
    }

    const existing = this.inflight.get(key) as Promise<T> | undefined;
    if (existing) {
      this.coalesces++;
      this.track('coalesce', key, meta);
      return existing;
    }

    this.misses++;
    this.track('miss', key, meta);

    const generation = this.generation;
    const effectiveTtl = ttlMs ?? this.ttlMs;
    const pending = (async () => {
      const value = await producer();
      this.storeLoaded(key, value, effectiveTtl, producer, generation);
      return value;
    })();

    this.inflight.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.inflight.get(key) === pending) this.inflight.delete(key);
    }
  }

  /** Fresh value only — stale entries read as a miss for callers that manage their own reload. */
  get<T>(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;

    const now = Date.now();
    if (now >= entry.expiresAt) {
      this.store.delete(key);
      this.track('expire', key);
      return undefined;
    }
    if (entry.stale) return undefined;

    this.store.delete(key);

    const remaining = entry.expiresAt - now;
    if (entry.ttlMs < this.ttlMs) {
      // Short-TTL entries never slide; they expire on schedule.
    } else if (remaining <= this.slideWindowMs) {
      entry.slideWindowHits += 1;
      if (entry.slideWindowHits >= this.slideMinHits) {
        entry.expiresAt = now + this.ttlMs;
        entry.bornAt = now;
        entry.slideWindowHits = 0;
        this.slides++;
        this.track('slide', key);
      }
    } else {
      entry.slideWindowHits = 0;
    }

    entry.lastAccessAt = now;
    this.store.set(key, entry);
    this.hits++;
    return entry.value as T;
  }

  set<T>(
    key: string,
    value: T,
    ttlMs: number = this.ttlMs,
    producer?: () => Promise<unknown>,
  ): void {
    const now = Date.now();
    const previous = this.store.get(key);
    if (previous) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      this.evictLru(Math.max(1, Math.floor(this.maxEntries * 0.05)));
    }

    this.store.set(key, {
      value,
      expiresAt: now + ttlMs,
      bornAt: now,
      slideWindowHits: 0,
      ttlMs,
      stale: false,
      producer: producer ?? previous?.producer,
      lastAccessAt: previous?.lastAccessAt ?? now,
    });
  }

  /** Hard invalidation — the next read waits for the DB. Use for the users a write is about. */
  delete(key: string): void {
    this.noteInvalidation(key);
    this.queues.high.delete(key);
    this.queues.low.delete(key);
    this.store.delete(key);
  }

  /** Bumped on every invalidation / stale mark so in-flight loads can tell they raced a write. */
  private generation = 0;
  private recentInvalidations: { prefix: string; generation: number }[] = [];
  private recentStaleMarks: { prefix: string; generation: number }[] = [];

  private noteInvalidation(prefix: string): void {
    this.generation += 1;
    // Requests arriving after a write must not join a load that started before it.
    for (const key of [...this.inflight.keys()]) {
      if (key.startsWith(prefix)) this.inflight.delete(key);
    }
    this.recentInvalidations.push({ prefix, generation: this.generation });
    if (this.recentInvalidations.length > 500) this.recentInvalidations.splice(0, 250);
  }

  private static touchedSince(
    marks: { prefix: string; generation: number }[],
    key: string,
    generation: number,
  ): boolean {
    for (let i = marks.length - 1; i >= 0; i--) {
      const mark = marks[i];
      if (mark.generation <= generation) return false;
      if (key.startsWith(mark.prefix)) return true;
    }
    return false;
  }

  private invalidatedSince(key: string, generation: number): boolean {
    return ModuleReadCache.touchedSince(this.recentInvalidations, key, generation);
  }

  /** Stores a finished load unless a write invalidated the key meanwhile; a stale mark keeps it stale. */
  private storeLoaded(
    key: string,
    value: unknown,
    ttlMs: number,
    producer: () => Promise<unknown>,
    generation: number,
  ): void {
    if (this.invalidatedSince(key, generation)) return;
    this.set(key, value, ttlMs, producer);
    if (ModuleReadCache.touchedSince(this.recentStaleMarks, key, generation)) {
      const entry = this.store.get(key);
      if (entry) entry.stale = true;
      this.enqueueRefresh(key, producer, ttlMs, 'low');
    }
  }

  deleteByPrefix(prefix: string): number {
    this.noteInvalidation(prefix);
    for (const lane of [this.queues.high, this.queues.low]) {
      for (const key of [...lane.keys()]) {
        if (key.startsWith(prefix)) lane.delete(key);
      }
    }
    let n = 0;
    for (const key of [...this.store.keys()]) {
      if (key.startsWith(prefix)) {
        this.store.delete(key);
        n++;
      }
    }
    if (n > 0) {
      this.track('invalidate', prefix, { route: `prefix:${n}` });
    }
    return n;
  }

  /**
   * Soft invalidation for readers a write is not about: entries keep serving instantly
   * and are reloaded in the background. With `refresh`, entries used in the last 30 min
   * are queued for reload now (lane `low` unless given), so the next read is already fresh.
   */
  markStaleByPrefix(prefix: string, opts: { refresh?: boolean; lane?: RefreshLane } = {}): number {
    this.generation += 1;
    this.recentStaleMarks.push({ prefix, generation: this.generation });
    if (this.recentStaleMarks.length > 500) this.recentStaleMarks.splice(0, 250);

    const now = Date.now();
    let n = 0;
    for (const [key, entry] of this.store) {
      if (!key.startsWith(prefix)) continue;
      entry.stale = true;
      n++;
      if (opts.refresh && entry.producer && now - entry.lastAccessAt <= ACTIVE_WINDOW_MS) {
        this.enqueueRefresh(key, entry.producer, entry.ttlMs, opts.lane ?? 'low');
      }
    }
    return n;
  }

  // ── Background refresh queue ────────────────────────────────────────────────

  private queues: Record<RefreshLane, Map<string, RefreshJob>> = {
    high: new Map(),
    low: new Map(),
  };
  private running = 0;
  private idleWaiters: Array<() => void> = [];

  enqueueRefresh(
    key: string,
    producer: () => Promise<unknown>,
    ttlMs: number,
    lane: RefreshLane = 'low',
  ): void {
    if (lane === 'high') this.queues.low.delete(key);
    else if (this.queues.high.has(key)) return;
    this.queues[lane].set(key, { producer, ttlMs });
    this.pump();
  }

  /** Resolves once the background queue is empty (or after `maxWaitMs`). */
  whenIdle(maxWaitMs = 30_000): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, maxWaitMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.idleWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private isIdle(): boolean {
    return this.running === 0 && this.queues.high.size === 0 && this.queues.low.size === 0;
  }

  private pump(): void {
    while (this.running < this.bgConcurrency) {
      const lane: RefreshLane | null = this.queues.high.size
        ? 'high'
        : this.queues.low.size
          ? 'low'
          : null;
      if (!lane) break;
      const next = this.queues[lane].entries().next().value as [string, RefreshJob];
      const [key, job] = next;
      this.queues[lane].delete(key);
      // A foreground load is already reloading this key.
      if (this.inflight.has(key)) continue;
      this.running++;
      void this.runRefresh(key, job).finally(() => {
        this.running--;
        this.pump();
      });
    }
    if (this.isIdle() && this.idleWaiters.length) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      waiters.forEach((w) => w());
    }
  }

  private async runRefresh(key: string, job: RefreshJob): Promise<void> {
    const generation = this.generation;
    // Background refreshes use the heavy pool so they never queue in front of user requests.
    const pending = runOnHeavyPool(async () => {
      const value = await job.producer();
      this.storeLoaded(key, value, job.ttlMs, job.producer, generation);
      return value;
    });
    this.inflight.set(key, pending);
    try {
      await pending;
      this.refreshes++;
      this.track('refresh', key);
    } catch (err) {
      // Keep serving the stale value; the next read queues another attempt.
      console.warn(`[${this.consoleTag}] background refresh failed ns=${key.split(':')[0]}`, (err as Error)?.message);
    } finally {
      if (this.inflight.get(key) === pending) this.inflight.delete(key);
    }
  }

  clear(): void {
    this.store.clear();
  }

  get isEmpty(): boolean {
    return this.store.size === 0;
  }

  has(key: string): boolean {
    const entry = this.store.get(key);
    if (!entry) return false;
    if (Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return false;
    }
    return true;
  }

  private evictLru(count: number): void {
    let evicted = 0;
    for (const key of this.store.keys()) {
      this.store.delete(key);
      this.evictions++;
      this.track('evict', key);
      if (++evicted >= count) break;
    }
  }

  private sweepExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.store) {
      if (now >= entry.expiresAt) {
        this.store.delete(key);
        this.track('expire', key);
      } else if (entry.producer && now - entry.lastAccessAt > ACTIVE_WINDOW_MS) {
        // Producers close over request data; don't hold them for idle entries.
        entry.producer = undefined;
      }
    }
  }

  private ensureLogDir(): void {
    try {
      fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
    } catch {
      // ignore
    }
  }

  private track(
    outcome: CacheOutcome,
    key: string,
    meta?: { route?: string; orgId?: string | null },
  ): void {
    // Hits and stale serves are the hot path — counted, not written to disk.
    if (outcome === 'hit' || outcome === 'stale') return;
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      outcome,
      keyHash: hashKey(key),
      ns: key.split(':')[0] ?? 'unknown',
      size: this.store.size,
      route: meta?.route,
      orgId: meta?.orgId ?? undefined,
    });
    if (outcome === 'evict') {
      console.log(`[${this.consoleTag}] ${outcome} ns=${key.split(':')[0]} size=${this.store.size}`);
    }
    try {
      fs.appendFile(this.logPath, line + '\n', () => undefined);
      if (++this.writesSinceRotateCheck >= 500) {
        this.writesSinceRotateCheck = 0;
        this.maybeRotateLog();
      }
    } catch {
      // best-effort
    }
  }

  private writesSinceRotateCheck = 0;

  private maybeRotateLog(): void {
    fs.stat(this.logPath, (err, stat) => {
      if (err || stat.size < 5 * 1024 * 1024) return;
      fs.rename(this.logPath, `${this.logPath}.${Date.now()}.bak`, () => undefined);
    });
  }
}

function hashKey(key: string): string {
  let h = 0;
  for (let i = 0; i < key.length; i++) {
    h = (Math.imul(31, h) + key.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Process-wide shared store for all tab modules. */
export const moduleReadCache = new ModuleReadCache();

/** Fingerprint helper for query bags. */
export function fingerprintQuery(
  parts: Array<string | number | boolean | null | undefined | object>,
): string {
  return parts.map((p) => JSON.stringify(p ?? '')).join('|');
}

export { buildCacheKey };
