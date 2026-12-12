/**
 * Task-module read cache (Plan A + Plan B).
 *
 * - Plan B (cold): miss / empty → load from DB, store, optional related warmup.
 * - Plan A (warm): subsequent reads hit cache (LRU touch + optional sliding TTL).
 *
 * Policy (task module only — does not change global CacheProvider):
 * - TTL = 7 days from write / last slide.
 * - Sliding reset only in the last hour before expiry, and only if the entry
 *   was accessed often enough in that window (default: 2 hits).
 * - Bounded store with true LRU eviction (least-recently-used first).
 * - Singleflight coalesce for identical in-flight keys.
 * - Append-only JSONL tracker under logs/task-read-cache.log.
 */

import fs from 'fs';
import path from 'path';

import { buildCacheKey } from '../../../utils/cacheProvider';

export const TASK_SUMMARY_NS = 'task-summary';
export const WORKSPACE_FOCUS_NS = 'workspace-focus';

/** 7 days. */
export const TASK_READ_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Last hour of the TTL — sliding window. */
export const TASK_READ_SLIDE_WINDOW_MS = 60 * 60 * 1000;
/** Hits required inside the slide window before TTL is reset. */
export const TASK_READ_SLIDE_MIN_HITS = 2;
/** Max entries (summary + focus combined). */
export const TASK_READ_MAX_ENTRIES = 2_000;

type CacheOutcome = 'hit' | 'miss' | 'coalesce' | 'slide' | 'invalidate' | 'evict' | 'expire';

interface TaskCacheEntry {
  value: unknown;
  /** Absolute expiry timestamp. */
  expiresAt: number;
  /** When the entry was first stored (or last slid). */
  bornAt: number;
  /** Accesses counted only while inside the slide window. */
  slideWindowHits: number;
}

export interface TaskReadCacheStats {
  size: number;
  hits: number;
  misses: number;
  slides: number;
  evictions: number;
  coalesces: number;
}

class TaskReadCache {
  private store = new Map<string, TaskCacheEntry>();
  private inflight = new Map<string, Promise<unknown>>();
  private readonly logPath: string;
  private cleanupTimer: NodeJS.Timeout | null = null;

  hits = 0;
  misses = 0;
  slides = 0;
  evictions = 0;
  coalesces = 0;

  constructor(
    private readonly ttlMs: number = TASK_READ_TTL_MS,
    private readonly slideWindowMs: number = TASK_READ_SLIDE_WINDOW_MS,
    private readonly slideMinHits: number = TASK_READ_SLIDE_MIN_HITS,
    private readonly maxEntries: number = TASK_READ_MAX_ENTRIES,
  ) {
    this.logPath = path.join(process.cwd(), 'logs', 'task-read-cache.log');
    this.ensureLogDir();
    // Sweep expired entries every 15 minutes so dead keys don't sit forever.
    this.cleanupTimer = setInterval(() => this.sweepExpired(), 15 * 60 * 1000);
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref();
    }
  }

  getStats(): TaskReadCacheStats {
    return {
      size: this.store.size,
      hits: this.hits,
      misses: this.misses,
      slides: this.slides,
      evictions: this.evictions,
      coalesces: this.coalesces,
    };
  }

  /**
   * Read-through with singleflight.
   * Cold miss (Plan B) runs `producer` once; warm hits (Plan A) return cached.
   */
  async getOrLoad<T>(
    key: string,
    producer: () => Promise<T>,
    meta?: { route?: string; orgId?: string | null },
  ): Promise<T> {
    const hit = this.get<T>(key);
    if (hit !== undefined) {
      this.track('hit', key, meta);
      return hit;
    }

    const existing = this.inflight.get(key) as Promise<T> | undefined;
    if (existing) {
      this.coalesces++;
      this.track('coalesce', key, meta);
      return existing;
    }

    this.misses++;
    this.track('miss', key, meta);

    const pending = (async () => {
      const value = await producer();
      this.set(key, value);
      return value;
    })();

    this.inflight.set(key, pending);
    try {
      return await pending;
    } finally {
      this.inflight.delete(key);
    }
  }

  get<T>(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;

    const now = Date.now();
    if (now >= entry.expiresAt) {
      this.store.delete(key);
      this.track('expire', key);
      return undefined;
    }

    // LRU touch: re-insert so Map order puts this key at the end.
    this.store.delete(key);

    const remaining = entry.expiresAt - now;
    if (remaining <= this.slideWindowMs) {
      entry.slideWindowHits += 1;
      if (entry.slideWindowHits >= this.slideMinHits) {
        entry.expiresAt = now + this.ttlMs;
        entry.bornAt = now;
        entry.slideWindowHits = 0;
        this.slides++;
        this.track('slide', key);
      }
    } else {
      // Outside slide window — reset window counter so "frequent" is measured only near end.
      entry.slideWindowHits = 0;
    }

    this.store.set(key, entry);
    this.hits++;
    return entry.value as T;
  }

  set<T>(key: string, value: T): void {
    const now = Date.now();
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      this.evictLru(Math.max(1, Math.floor(this.maxEntries * 0.05)));
    }

    this.store.set(key, {
      value,
      expiresAt: now + this.ttlMs,
      bornAt: now,
      slideWindowHits: 0,
    });
  }

  delete(key: string): void {
    this.store.delete(key);
  }

  deleteByPrefix(prefix: string): number {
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

  clear(): void {
    this.store.clear();
  }

  /** True when the task read cache has no entries (boot / total cold). */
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
      }
    }
  }

  private ensureLogDir(): void {
    try {
      fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
    } catch {
      // ignore — tracker becomes best-effort
    }
  }

  private track(
    outcome: CacheOutcome,
    key: string,
    meta?: { route?: string; orgId?: string | null },
  ): void {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      outcome,
      keyHash: hashKey(key),
      ns: key.split(':')[0] ?? 'unknown',
      size: this.store.size,
      route: meta?.route,
      orgId: meta?.orgId ?? undefined,
    });
    // Keep console light — only misses/slides/evicts; full trail goes to the log file.
    if (outcome === 'miss' || outcome === 'slide' || outcome === 'evict') {
      console.log(`[task-cache] ${outcome} ns=${key.split(':')[0]} size=${this.store.size}`);
    }
    try {
      fs.appendFile(this.logPath, line + '\n', () => undefined);
      void this.maybeRotateLog();
    } catch {
      // best-effort
    }
  }

  private maybeRotateLog(): void {
    try {
      const stat = fs.statSync(this.logPath);
      // Rotate at ~5 MB.
      if (stat.size < 5 * 1024 * 1024) return;
      const rotated = `${this.logPath}.${Date.now()}.bak`;
      fs.renameSync(this.logPath, rotated);
    } catch {
      // ignore
    }
  }
}

function hashKey(key: string): string {
  // Short stable fingerprint — avoid writing full keys (may include user ids).
  let h = 0;
  for (let i = 0; i < key.length; i++) {
    h = (Math.imul(31, h) + key.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Process-wide task read cache singleton. */
export const taskReadCache = new TaskReadCache();

export function taskSummaryCacheKey(
  organizationId: string | null | undefined,
  userId: string,
  page: number,
  pageSize: number,
  filterFingerprint: string,
): string {
  return buildCacheKey(
    TASK_SUMMARY_NS,
    organizationId,
    userId,
    String(page),
    String(pageSize),
    filterFingerprint,
  );
}

export function workspaceFocusCacheKey(
  organizationId: string | null | undefined,
  userId: string,
  filterFingerprint: string,
): string {
  return buildCacheKey(WORKSPACE_FOCUS_NS, organizationId, userId, filterFingerprint);
}

/**
 * Drop cached task list + focus for an org (call after mutations).
 */
export function invalidateTaskListCachesForOrg(
  organizationId: string | null | undefined,
): void {
  const prefix = buildCacheKey(TASK_SUMMARY_NS, organizationId);
  const focusPrefix = buildCacheKey(WORKSPACE_FOCUS_NS, organizationId);
  taskReadCache.deleteByPrefix(prefix);
  taskReadCache.deleteByPrefix(focusPrefix);
}
