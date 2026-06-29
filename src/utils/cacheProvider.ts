/**
 * CacheProvider — single seam for all server-side caching.
 *
 * Per DATA_ACCESS_STANDARDS §8, expensive repeatable reads (dashboards,
 * summaries) are cached with a short TTL behind this interface so the backing
 * store can be swapped (in-memory now, Redis once we run multiple backend
 * instances) without touching any call site.
 *
 * Tenant isolation rule: cache keys MUST include `organizationId` (and
 * userId/role where access differs per user). Use `buildCacheKey` to make that
 * the path of least resistance.
 */

export interface CacheProvider {
  get<T>(key: string): T | undefined;
  set<T>(key: string, value: T, ttlMs?: number): void;
  delete(key: string): void;
  /** Remove every entry whose key starts with the given prefix. */
  deleteByPrefix(prefix: string): void;
  clear(): void;
}

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 60 * 1000; // 60s — matches the dashboard refresh budget
const DEFAULT_MAX_ENTRIES = 5000;

/**
 * Simple in-memory cache with per-entry TTL and bounded size.
 *
 * Eviction is insertion-order based (Map preserves it): when over capacity we
 * drop the oldest entries. That is sufficient for short-TTL dashboard data; it
 * is intentionally not a full LRU to keep the hot path allocation-free.
 */
export class InMemoryCacheProvider implements CacheProvider {
  private store = new Map<string, CacheEntry>();

  constructor(
    private readonly defaultTtlMs: number = DEFAULT_TTL_MS,
    private readonly maxEntries: number = DEFAULT_MAX_ENTRIES,
  ) {}

  get<T>(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  set<T>(key: string, value: T, ttlMs: number = this.defaultTtlMs): void {
    if (this.store.size >= this.maxEntries && !this.store.has(key)) {
      this.evictOldest();
    }
    this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  delete(key: string): void {
    this.store.delete(key);
  }

  deleteByPrefix(prefix: string): void {
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) {
        this.store.delete(key);
      }
    }
  }

  clear(): void {
    this.store.clear();
  }

  private evictOldest(): void {
    // Drop ~5% of capacity at once so we don't evict on every single insert.
    const toEvict = Math.max(1, Math.floor(this.maxEntries * 0.05));
    let evicted = 0;
    for (const key of this.store.keys()) {
      this.store.delete(key);
      if (++evicted >= toEvict) break;
    }
  }
}

/** Process-wide singleton. Swap the construction here for Redis when scaling out. */
export const cache: CacheProvider = new InMemoryCacheProvider();

/**
 * Build an org-scoped cache key. Pass the organizationId first so every key is
 * tenant-isolated by construction; append any user/role/param discriminators.
 */
export function buildCacheKey(
  namespace: string,
  organizationId: string | null | undefined,
  ...parts: Array<string | number | null | undefined>
): string {
  const scoped = [namespace, organizationId ?? 'no-org', ...parts.map((p) => p ?? '_')];
  return scoped.join(':');
}

/**
 * Read-through helper: return the cached value for `key`, otherwise run
 * `producer`, cache its result, and return it. Errors from `producer` are not
 * cached.
 */
export async function getOrSet<T>(
  key: string,
  producer: () => Promise<T>,
  ttlMs?: number,
): Promise<T> {
  const hit = cache.get<T>(key);
  if (hit !== undefined) return hit;
  const value = await producer();
  cache.set(key, value, ttlMs);
  return value;
}
