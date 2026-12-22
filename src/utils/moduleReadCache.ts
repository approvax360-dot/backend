/**
 * Shared module read cache — Plan A (hit) + Plan B (cold miss → DB → store).
 *
 * Policy:
 * - TTL = 7 days from write / last slide
 * - Sliding reset only in the last hour before expiry, after ≥2 hits in that window
 * - Bounded LRU eviction
 * - Singleflight coalesce for identical in-flight keys
 * - JSONL tracker: logs/module-read-cache.log
 *
 * Keys MUST include organizationId (and userId when access differs per user).
 * Use buildCacheKey() from cacheProvider.
 */

import fs from 'fs';
import path from 'path';

import { buildCacheKey } from './cacheProvider';

/** 7 days. */
export const MODULE_READ_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Last hour of the TTL — sliding window. */
export const MODULE_READ_SLIDE_WINDOW_MS = 60 * 60 * 1000;
/** Hits required inside the slide window before TTL is reset. */
export const MODULE_READ_SLIDE_MIN_HITS = 2;
/** Max entries across all tab namespaces. */
export const MODULE_READ_MAX_ENTRIES = 8_000;

type CacheOutcome = 'hit' | 'miss' | 'coalesce' | 'slide' | 'invalidate' | 'evict' | 'expire';

interface CacheEntry {
  value: unknown;
  expiresAt: number;
  bornAt: number;
  slideWindowHits: number;
  ttlMs: number;
}

export interface ModuleReadCacheStats {
  size: number;
  hits: number;
  misses: number;
  slides: number;
  evictions: number;
  coalesces: number;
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

  constructor(
    private readonly ttlMs: number = MODULE_READ_TTL_MS,
    private readonly slideWindowMs: number = MODULE_READ_SLIDE_WINDOW_MS,
    private readonly slideMinHits: number = MODULE_READ_SLIDE_MIN_HITS,
    private readonly maxEntries: number = MODULE_READ_MAX_ENTRIES,
    logFileName: string = 'module-read-cache.log',
    consoleTag: string = 'module-cache',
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
    };
  }

  /**
   * Cache-first read. `ttlMs` overrides the 7-day default for data that also
   * changes outside HTTP writes (cron, notifications) and so needs a safety expiry.
   */
  async getOrLoad<T>(
    key: string,
    producer: () => Promise<T>,
    meta?: { route?: string; orgId?: string | null },
    ttlMs?: number,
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

    const generation = this.generation;
    const pending = (async () => {
      const value = await producer();
      // A write invalidated this key while we were loading — don't store pre-write data.
      if (!this.invalidatedSince(key, generation)) {
        this.set(key, value, ttlMs);
      }
      return value;
    })();

    this.inflight.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.inflight.get(key) === pending) this.inflight.delete(key);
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

    this.store.set(key, entry);
    this.hits++;
    return entry.value as T;
  }

  set<T>(key: string, value: T, ttlMs: number = this.ttlMs): void {
    const now = Date.now();
    if (this.store.has(key)) {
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
    });
  }

  delete(key: string): void {
    this.noteInvalidation(key);
    this.store.delete(key);
  }

  /** Bumped on every invalidation so in-flight loads can tell they raced a write. */
  private generation = 0;
  private recentInvalidations: { prefix: string; generation: number }[] = [];

  private noteInvalidation(prefix: string): void {
    this.generation += 1;
    // Requests arriving after a write must not join a load that started before it.
    for (const key of [...this.inflight.keys()]) {
      if (key.startsWith(prefix)) this.inflight.delete(key);
    }
    this.recentInvalidations.push({ prefix, generation: this.generation });
    if (this.recentInvalidations.length > 500) this.recentInvalidations.splice(0, 250);
  }

  private invalidatedSince(key: string, generation: number): boolean {
    for (let i = this.recentInvalidations.length - 1; i >= 0; i--) {
      const inv = this.recentInvalidations[i];
      if (inv.generation <= generation) return false;
      if (key.startsWith(inv.prefix)) return true;
    }
    return false;
  }

  deleteByPrefix(prefix: string): number {
    this.noteInvalidation(prefix);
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
      // ignore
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
    if (outcome === 'miss' || outcome === 'slide' || outcome === 'evict') {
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
