/**
 * Cross-user batch loader for shared records (DataLoader-style, but process-wide).
 *
 * Per-user queries differ (access filters), yet the rows they end up showing overlap
 * heavily — ten people looking at their lists usually share most of the same tasks.
 * So callers resolve *which ids* they may see with their own cheap query, then ask
 * the loader for the rows:
 *
 *   1. Ids already cached are answered from memory.
 *   2. Ids already being fetched join that in-flight batch.
 *   3. Remaining ids from every concurrent request are pooled for `windowMs`,
 *      de-duplicated, sorted (index order) and fetched with ONE `id IN (...)` query
 *      (split at `maxBatch`).
 *   4. Waiters are resolved first; rows are written to the cache afterwards on the
 *      next tick, so responses never wait on bookkeeping.
 *
 * Invalidation is generation-based: a row cleared while its batch is in flight is
 * handed to the waiters already queued but never stored.
 */

export type BatchLoaderOptions<V> = {
  name: string;
  /** Fetch rows for the given (sorted, unique) ids. Missing ids simply aren't in the map. */
  batchFn: (ids: string[]) => Promise<Map<string, V>>;
  windowMs?: number;
  maxBatch?: number;
  ttlMs?: number;
  maxEntries?: number;
};

type Entry<V> = { value: V | null; expiresAt: number };

export type BatchLoaderStats = {
  name: string;
  size: number;
  hits: number;
  joined: number;
  batches: number;
  idsFetched: number;
  idsRequested: number;
};

export class BatchLoader<V> {
  private readonly name: string;
  private readonly batchFn: (ids: string[]) => Promise<Map<string, V>>;
  private readonly windowMs: number;
  private readonly maxBatch: number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  private readonly cache = new Map<string, Entry<V>>();
  private readonly inflight = new Map<string, Promise<V | null>>();
  private readonly generation = new Map<string, number>();
  private globalGen = 0;

  private pending = new Map<string, { resolve: (v: V | null) => void; reject: (e: unknown) => void }[]>();
  private timer: NodeJS.Timeout | null = null;

  private hits = 0;
  private joined = 0;
  private batches = 0;
  private idsFetched = 0;
  private idsRequested = 0;

  constructor(opts: BatchLoaderOptions<V>) {
    this.name = opts.name;
    this.batchFn = opts.batchFn;
    this.windowMs = opts.windowMs ?? 8;
    this.maxBatch = opts.maxBatch ?? 400;
    this.ttlMs = opts.ttlMs ?? 60_000;
    this.maxEntries = opts.maxEntries ?? 5_000;
  }

  load(id: string): Promise<V | null> {
    this.idsRequested++;
    const now = Date.now();
    const hit = this.cache.get(id);
    if (hit && hit.expiresAt > now) {
      this.hits++;
      // Refresh recency for LRU eviction.
      this.cache.delete(id);
      this.cache.set(id, hit);
      return Promise.resolve(hit.value);
    }
    if (hit) this.cache.delete(id);

    const running = this.inflight.get(id);
    if (running) {
      this.joined++;
      return running;
    }

    const promise = new Promise<V | null>((resolve, reject) => {
      const waiters = this.pending.get(id);
      if (waiters) waiters.push({ resolve, reject });
      else this.pending.set(id, [{ resolve, reject }]);
    });
    this.inflight.set(id, promise);
    promise.catch(() => undefined);

    if (this.pending.size >= this.maxBatch) this.flush();
    else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.windowMs);
      if (typeof this.timer.unref === 'function') this.timer.unref();
    }
    return promise;
  }

  /** Rows in the same order as `ids`; ids that no longer exist are dropped. */
  async loadMany(ids: string[]): Promise<V[]> {
    const rows: (V | null)[] = await Promise.all(ids.map((id) => this.load(id)));
    return rows.filter((r) => r !== null) as V[];
  }

  clear(id: string): void {
    this.cache.delete(id);
    this.inflight.delete(id);
    this.generation.set(id, (this.generation.get(id) ?? 0) + 1);
  }

  clearAll(): void {
    this.cache.clear();
    this.inflight.clear();
    this.globalGen++;
  }

  stats(): BatchLoaderStats {
    return {
      name: this.name,
      size: this.cache.size,
      hits: this.hits,
      joined: this.joined,
      batches: this.batches,
      idsFetched: this.idsFetched,
      idsRequested: this.idsRequested,
    };
  }

  private flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pending.size === 0) return;
    const batch = this.pending;
    this.pending = new Map();

    const ids = [...batch.keys()].sort();
    for (let i = 0; i < ids.length; i += this.maxBatch) {
      void this.runChunk(ids.slice(i, i + this.maxBatch), batch);
    }
  }

  private async runChunk(
    ids: string[],
    waitersById: Map<string, { resolve: (v: V | null) => void; reject: (e: unknown) => void }[]>,
  ): Promise<void> {
    const gens = new Map(ids.map((id) => [id, this.generation.get(id) ?? 0]));
    const globalGen = this.globalGen;
    const promises = new Map(ids.map((id) => [id, this.inflight.get(id)]));
    this.batches++;
    this.idsFetched += ids.length;

    let rows: Map<string, V>;
    try {
      rows = await this.batchFn(ids);
    } catch (err) {
      for (const id of ids) {
        if (this.inflight.get(id) === promises.get(id)) this.inflight.delete(id);
        for (const w of waitersById.get(id) ?? []) w.reject(err);
      }
      return;
    }

    for (const id of ids) {
      const value = rows.get(id) ?? null;
      for (const w of waitersById.get(id) ?? []) w.resolve(value);
    }

    setImmediate(() => {
      const expiresAt = Date.now() + this.ttlMs;
      for (const id of ids) {
        if (this.inflight.get(id) === promises.get(id)) this.inflight.delete(id);
        const stillValid = globalGen === this.globalGen && (this.generation.get(id) ?? 0) === gens.get(id);
        if (!stillValid) continue;
        this.cache.set(id, { value: rows.get(id) ?? null, expiresAt });
      }
      while (this.cache.size > this.maxEntries) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
    });
  }
}

export function createBatchLoader<V>(opts: BatchLoaderOptions<V>): BatchLoader<V> {
  return new BatchLoader(opts);
}
