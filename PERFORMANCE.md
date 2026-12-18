# ApprovaX360 — Application Speed Plan

Goal: keep the app snappy when many users open at once (login → dashboard → create task), especially on the **test VPS + Atlas** setup.

## Current bottlenecks (baseline)

| Layer | Today | Crowd / idle failure |
|-------|--------|----------------------|
| App | PM2 `instances: 1` | One Node process serializes heavy work |
| Cache | In-memory `moduleReadCache` (7d) for **tabs only** | Empty after restart; `/users` not cached |
| DB | Atlas via Prisma | Cold idle + full-ish list queries → 1–2s+ red badges |
| Lookups | `GET /users`, `/projects`, `/departments` uncached | Stampede on every form open |
| Mobile Hive | Filled only after online Create Task | Empty → “failed to fetch users” offline |
| Rate limit | Soft 429 | Protects server; does not make queries fast |

## Phased plan

### Phase 1 — Query optimization (indexes + slim select + lookup cache) ✅ done (code)

**Do first.** Highest ROI, no new infra.

1. **Indexes** on filter fields used by list queries — added in `prisma/schema.prisma`  
   - `User`: `[organizationId]`, `[organizationId, active]`  
   - `Department`: `[organizationId]`  
   - `Project`: `[organizationId, isArchived]` (org index already existed)  
   - **Apply on Atlas:** `npx prisma db push` (or your usual migrate) on the target env
2. **Only needed fields** — no password; no membership trees on assignee pickers  
   - Default `GET /users` = slim lookup shape  
   - Admin memberships only when `includeInactive=true` or `includeMemberships=true`
3. **Cache lookups** in `moduleReadCache` (same 7d TTL / singleflight as tabs)  
   - Namespaces: `lookup-users`, `lookup-projects`, `lookup-departments`  
   - Invalidate on create/update/delete (and project archive/duplicate)
4. **Avoid collection scans** — `where` uses indexed org (+ active / archived); `select` instead of heavy `include` where lists allow

**Files touched:** `PERFORMANCE.md`, `prisma/schema.prisma`, `information/cache/tabCache.ts`, `controllers/userController.ts`, `projectController.ts`, `departmentController.ts`

### Phase 2 — Warm cache + idle keep-alive ✅ done (code)

- Boot warm of lookup keys for active/trial orgs (`lookupWarmService.ts`)  
- Idle Mongo ping every `LOOKUP_IDLE_MS` (default 5m) + force re-warm every N ticks / if cache empty  
- Mobile: `LookupPrefetch` seeds Hive users/projects/depts after login + session restore (non-blocking; auth unchanged)  
- Create Task: per-lookup refresh; soft-fail when Hive already has users/projects  

**Env (optional):** `LOOKUP_WARM_ENABLED`, `LOOKUP_WARM_MAX_ORGS`, `LOOKUP_IDLE_MS`, `LOOKUP_REWARM_EVERY`  

**Still remember later:** `npx prisma db push` for Phase 1 indexes on Atlas.

### Phase 3 — Atlas pool + tier 📋 planned (not implemented yet)

**Goal:** stop cold-connection storms and know whether lag is **pool**, **tier limit**, or **slow query** — before spending on Redis / multi-PM2.

**Today (baseline to change):**
- `DATABASE_URL` has `retryWrites` + `w=majority` (+ `appName`) — **no** `maxPoolSize` / `minPoolSize`
- Driver default ~`maxPoolSize=100`, `minPoolSize=0` → pool grows on demand after idle → first crowd after weekend opens many sockets at once
- PM2 **`instances: 1`** → one Prisma client / one pool (good; keep it that way in Phase 3)
- Already have `[slow-query]` (`SLOW_QUERY_MS`, default 300) and `[slow-request]` (`SLOW_REQUEST_MS`, default 1000)
- Index helper exists: `src/scripts/createPerformanceIndexes.ts` (dry-run / `--apply`)

---

#### 3A — Tune pool on `DATABASE_URL` (config only, no code required)

**What we will do**
1. Confirm Atlas cluster **tier** in Atlas UI (M0 / Flex / M10 / …) and note **max connections per node**.
2. Append pool params to **test** `DATABASE_URL` only first (VPS / local `.env` — never commit secrets):

```text
...existing...&maxPoolSize=20&minPoolSize=5&maxIdleTimeMS=60000&waitQueueTimeoutMS=10000
```

| Param | Planned test value | Why |
|-------|--------------------|-----|
| `maxPoolSize` | **20** (single Node) | Cap concurrent sockets; avoid approaching Atlas limit; with 1 PM2 process this is plenty for form/list traffic |
| `minPoolSize` | **5** | Keep sockets warm after idle (pairs with Phase 2 ping); cuts “open 20 new TLS conns at once” |
| `maxIdleTimeMS` | **60000** | Recycle idle sockets before middleboxes drop them oddly |
| `waitQueueTimeoutMS` | **10000** | Fail loud if pool exhausted instead of hanging forever |

3. Restart backend (PM2 / local) so Prisma picks up the new URL.
4. **Do not** raise `instances` in Phase 3 — each process × `maxPoolSize` multiplies Atlas connections.

**Formula we follow**
`instances × maxPoolSize` ≪ Atlas connection limit (leave headroom for Compass, cron, second env).  
Example: M10 ≈ 1500 → even 50 is fine; M0/Flex ≈ 500 → keep `1 × 20` safe.  
If later Phase 4 goes to 2 PM2 workers → drop per-process `maxPoolSize` (e.g. 10 each).

**Explicitly not in 3A**
- Changing Prisma schema / controllers  
- Buying a higher tier (only recommend after 3B numbers)  
- Redis

---

#### 3B — Fake crowd test (confirm tier / pool under load)

**What we will do**
1. Record baseline from Atlas **Metrics → Connections** (and CPU/ops) before the test.
2. Run a short concurrent script against **test** API (authenticated), e.g. 30–50 parallel “open app” bursts:

   - `GET /users`  
   - `GET /projects`  
   - `GET /departments`  
   - one tab list (e.g. task summary / focus)  

   Shape: ramp 10 → 30 → 50 concurrent clients; 2–3 rounds; measure p50/p95 latency + error rate.
3. Watch during/after:
   - Atlas **Connections** (spike? near tier max?)  
   - Atlas **connection refused / rate limit** messages  
   - App logs: `[slow-query]`, `[slow-request]`, `[lookup-warm]`, `[module-cache]` hit/miss  
   - Speed badge on web (users should be warm after Phase 1–2)
4. Decision table:

| Observation | Action |
|-------------|--------|
| Latency bad, connections low, many `COLLSCAN` / slow-query on users | Indexes / Phase 1 `db push` — not tier |
| Connections climb fast then errors; pool waits | Raise `maxPoolSize` slightly **or** confirm stampede (cache miss) |
| Connections near Atlas max | Upgrade tier **or** lower pool / fewer processes |
| First request after idle slow, then fine | Confirm `minPoolSize` + Phase 2 ping/rewarm working |
| Cache hits, DB still slow on uncached routes | Query/index work on those routes (Advisor) |

**Deliverable:** a small `scripts/crowd-smoke` (or k6/autocannon notes) documented in this file — run against test host only.

---

#### 3C — Performance Advisor + slow-query logs

**What we will do**
1. Atlas → cluster → **Performance Advisor** / **Profiler**: note suggested indexes (especially `users`, `projects`, `departments`, `tasks`).
2. Cross-check with app `[slow-query]` lines (collection + op + ms) during crowd test and normal use.
3. If Advisor suggests indexes we don’t have:
   - Prefer adding via `prisma/schema.prisma` `@@index` + `db push`, **or**
   - Extend `createPerformanceIndexes.ts` and `--apply` on test first.
4. Optionally lower noise: keep `SLOW_QUERY_MS=300` for test; use `1000` in prod if log spam.
5. After index apply, re-run a short crowd smoke and compare p95.

**Already in repo to use (no reinvent):**
- `database.ts` slow-query reporter  
- `server.ts` slow-request reporter  
- `npm run create:indexes` / `createPerformanceIndexes.ts`

---

#### Phase 3 order of work (when you say go)

1. Write Phase 3 section ✅ (this plan)  
2. You confirm Atlas **tier** name (M0/M10/…) for test cluster  
3. Patch **test** `.env` `DATABASE_URL` pool params + restart  
4. Add/run crowd smoke against test API  
5. Read Atlas Metrics + Advisor + `[slow-query]` → decide index vs tier vs pool tweak  
6. Only then: prod `.env` same pool values (if test OK)  
7. Update this doc with measured numbers  

**Out of scope for Phase 3:** Redis, PM2 cluster mode, load balancer, changing auth.

### Phase 4 — Shared cache + multi-process

- Redis for shared read cache (required before PM2 cluster helps)  
- Optional BullMQ for heavy writes (exports, fan-out) — not for every GET  
- Load balance / sticky SSE only if Node CPU is saturated and DB is fine

## Phase 1 — endpoint rules

| Endpoint | Fetch shape | Cache | Invalidate |
|----------|-------------|-------|------------|
| `GET /users` | Slim: id, name, email, role, additionalRoles, departmentId, active, department{id,name}. Memberships only if admin detail flags | Yes (key includes flags) | User create/update/delete/deactivate |
| `GET /projects` | Scalars + createdBy{id,name,email}; `_count` kept for UI | Yes | Project create/update/delete/archive |
| `GET /departments` | Scalars + parent/children ids/names; `_count` kept for UI | Yes | Department create/update/delete |

## How to verify

1. Open create-task / task form twice — second `GET /users` should be cache hit (check `logs/module-read-cache.log`).  
2. Speed badge on users should drop from ~1–2s toward ms on warm cache.  
3. After user create in admin, next `/users` must miss once then refill (invalidation).  
4. `npx prisma db push` (or migrate) so new indexes exist on Atlas.

## Out of scope for Phase 1

- Redis / queues / load balancer  
- Changing auth online/offline behavior  
- Caching full task detail graphs  

---

*Last updated: Phase 3 planned (pool + crowd test + Advisor) — not implemented yet.*
