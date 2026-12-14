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
      void this.maybeRotateLog();
    } catch {
      // best-effort
    }
  }

  private maybeRotateLog(): void {
    try {
      const stat = fs.statSync(this.logPath);
      if (stat.size < 5 * 1024 * 1024) return;
      fs.renameSync(this.logPath, `${this.logPath}.${Date.now()}.bak`);
    } catch {
      // ignore
    }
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
