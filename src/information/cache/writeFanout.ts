/**
 * Write fan-out — what happens to caches and live updates after a successful write.
 *
 *   1. Writer (sync, now): their own cache entries are dropped, so the UI refetch that
 *      follows their response reads the DB once and repopulates the cache.
 *   2. People the record is about (creator, assignee, approvers, subtask assignees,
 *      snag denager/approver): resolved off the request path, hard-refreshed, and sent a
 *      targeted live event (bursts merged per user).
 *   3. Everyone else in the org (debounced per org): entries are marked stale — they keep
 *      serving instantly — and reloaded through the bounded background queue; once it
 *      drains, one batched `background` event lets their screens pick up the fresh cache.
 *
 * Nothing here blocks the writer's response, and the DB only ever sees the background
 * queue's small, fixed concurrency for other users' reloads.
 */

import prisma from '../../database';
import { sseService, SseEventType } from '../../services/sseService';
import {
  buildCacheKey,
  invalidateDocInvitationsForOrg,
  invalidateNotifUnreadForUser,
  invalidateTaskAccessForOrg,
  invalidateTaskCachesForUser,
  invalidateTaskListCachesForOrg,
  moduleReadCache,
  SNAG_PROJECT_PREFIX,
  snagProjectCacheKey,
  TAB_NS,
} from './tabCache';
import { clearAllTaskRows, clearTaskRow } from './taskRowLoader';

type LiveEvent = { type: SseEventType; entity: string; entityId?: string };

export type WriteContext = {
  path: string;
  method: string;
  orgId?: string | null;
  actorId: string;
  /** Id parsed from the URL (`/api/tasks/:id/...`). */
  entityId?: string;
  /** Id of a record the write created, read from the JSON response. */
  createdId?: string;
  /** Audience looked up before the handler ran — needed for deletes. */
  preResolved?: Promise<Audience>;
  meta?: Record<string, unknown>;
};

export type Audience = { userIds: string[]; snagProjectId?: string };

const TASK_PATHS = ['/api/tasks', '/api/subtasks', '/api/approvals', '/api/snag', '/api/pcs'];
const TASK_ADJACENT_PATHS = ['/api/reminders', '/api/task-folders', '/api/projects'];
const VISIBILITY_PATHS = ['/api/access-rights', '/api/departments', '/api/users'];

const USER_FLUSH_MS = 400;
const ORG_DEBOUNCE_MS = 3_000;
const ORG_MAX_WAIT_MS = 15_000;
const ORG_IDLE_WAIT_MS = 30_000;

const ID_RE = /^[0-9a-fA-F-]{24,36}$/;
const isId = (v: unknown): v is string => typeof v === 'string' && ID_RE.test(v);

const startsWithAny = (path: string, prefixes: string[]) => prefixes.some((p) => path.startsWith(p));

/** True for writes this module owns (task / approval / snag / visibility families). */
export function isFanoutPath(path: string): boolean {
  return startsWithAny(path, TASK_PATHS) || startsWithAny(path, TASK_ADJACENT_PATHS) || startsWithAny(path, VISIBILITY_PATHS);
}

// ── Audience resolution ─────────────────────────────────────────────────────────

async function taskAudience(taskId: string): Promise<string[]> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { creatorId: true, assigneeId: true },
  });
  if (!task) return [];
  const [approvers, subtasks] = await Promise.all([
    prisma.taskApprover.findMany({ where: { taskId }, select: { approverUserId: true } }),
    prisma.subtask.findMany({ where: { parentTaskId: taskId }, select: { assigneeId: true } }),
  ]);
  return [
    task.creatorId,
    task.assigneeId,
    ...approvers.map((a) => a.approverUserId),
    ...subtasks.map((s) => s.assigneeId),
  ].filter((u): u is string => !!u);
}

async function snagAudience(snagId: string): Promise<Audience> {
  const snag = await prisma.snagItem.findUnique({
    where: { id: snagId },
    select: { projectId: true, createdById: true, denagerId: true, approverId: true },
  });
  if (!snag) return { userIds: [] };
  return {
    userIds: [snag.createdById, snag.denagerId, snag.approverId].filter((u): u is string => !!u),
    snagProjectId: snag.projectId,
  };
}

/** Who a write is about. One or two indexed reads, run off the request path. */
export async function resolveAudience(path: string, id?: string): Promise<Audience> {
  try {
    const snagProject = /^\/api\/snag\/projects\/([^/]+)/.exec(path)?.[1];
    if (path.startsWith('/api/snag/items/') && isId(id)) return await snagAudience(id);
    if (snagProject) {
      const viaItem = isId(id) && id !== snagProject ? await snagAudience(id) : { userIds: [] };
      return { userIds: viaItem.userIds, snagProjectId: snagProject };
    }
    if (!isId(id)) return { userIds: [] };
    if (path.startsWith('/api/tasks')) return { userIds: await taskAudience(id) };
    if (path.startsWith('/api/subtasks')) {
      const sub = await prisma.subtask.findUnique({
        where: { id },
        select: { parentTaskId: true, assigneeId: true },
      });
      if (!sub) return { userIds: [] };
      return { userIds: [...(sub.assigneeId ? [sub.assigneeId] : []), ...(await taskAudience(sub.parentTaskId))] };
    }
    if (path.startsWith('/api/approvals')) {
      const direct = await taskAudience(id);
      if (direct.length) return { userIds: direct };
      const row = await prisma.taskApprover.findUnique({ where: { id }, select: { taskId: true } });
      return { userIds: row ? await taskAudience(row.taskId) : [] };
    }
  } catch (err) {
    console.warn('[write-fanout] audience lookup failed', (err as Error)?.message);
  }
  return { userIds: [] };
}

// ── Live events ────────────────────────────────────────────────────────────────

function taskEventsFor(path: string, method: string, entityId?: string): LiveEvent[] {
  if (path.startsWith('/api/approvals')) {
    return [
      { type: 'approval.updated', entity: 'approval', entityId },
      { type: 'badge.updated', entity: 'badge' },
      { type: 'dashboard.refresh', entity: 'dashboard' },
    ];
  }
  if (path.includes('/comments')) return [{ type: 'task.commented', entity: 'task', entityId }];
  if (/\/(approve|reject|resubmit|complete|forward|due-date)/.test(path)) {
    return [
      { type: 'approval.updated', entity: 'approval', entityId },
      { type: 'task.updated', entity: 'task', entityId },
      { type: 'badge.updated', entity: 'badge' },
      { type: 'dashboard.refresh', entity: 'dashboard' },
    ];
  }
  const primary: LiveEvent =
    method === 'POST' && !entityId
      ? { type: 'task.created', entity: 'task' }
      : method === 'DELETE'
        ? { type: 'task.deleted', entity: 'task', entityId }
        : { type: 'task.updated', entity: 'task', entityId };
  return [primary, { type: 'badge.updated', entity: 'badge' }, { type: 'dashboard.refresh', entity: 'dashboard' }];
}

const eventKey = (e: LiveEvent) => `${e.type}|${e.entityId ?? ''}`;

/** Per-user merge window so a burst of writes becomes one set of events. */
const pendingUserEvents = new Map<string, { orgId?: string | null; actorId: string; events: Map<string, LiveEvent>; meta?: Record<string, unknown> }>();
let userFlushTimer: NodeJS.Timeout | null = null;

function queueUserEvents(
  userIds: Iterable<string>,
  events: LiveEvent[],
  orgId: string | null | undefined,
  actorId: string,
  meta?: Record<string, unknown>,
): void {
  for (const uid of userIds) {
    const slot = pendingUserEvents.get(uid) ?? { orgId, actorId, events: new Map(), meta };
    for (const e of events) slot.events.set(eventKey(e), e);
    pendingUserEvents.set(uid, slot);
  }
  if (!userFlushTimer) {
    userFlushTimer = setTimeout(flushUserEvents, USER_FLUSH_MS);
    if (typeof userFlushTimer.unref === 'function') userFlushTimer.unref();
  }
}

function flushUserEvents(): void {
  userFlushTimer = null;
  const batch = [...pendingUserEvents.entries()];
  pendingUserEvents.clear();
  for (const [uid, slot] of batch) {
    for (const e of slot.events.values()) {
      sseService.emitToUser(uid, {
        type: e.type,
        entity: e.entity,
        entityId: e.entityId,
        orgId: slot.orgId ?? undefined,
        actorId: slot.actorId,
        meta: slot.meta,
      });
    }
  }
}

// ── Org background phase ───────────────────────────────────────────────────────

type OrgPending = {
  timer: NodeJS.Timeout | null;
  firstAt: number;
  notified: Set<string>;
  events: Map<string, LiveEvent>;
  actorId: string;
};
const orgPending = new Map<string, OrgPending>();

function scheduleOrgBackground(orgId: string, notified: Iterable<string>, events: LiveEvent[], actorId: string): void {
  const now = Date.now();
  const slot = orgPending.get(orgId) ?? { timer: null, firstAt: now, notified: new Set<string>(), events: new Map(), actorId };
  for (const u of notified) slot.notified.add(u);
  for (const e of events) slot.events.set(eventKey(e), e);
  slot.actorId = actorId;
  if (slot.timer) clearTimeout(slot.timer);
  const wait = Math.max(0, Math.min(ORG_DEBOUNCE_MS, slot.firstAt + ORG_MAX_WAIT_MS - now));
  slot.timer = setTimeout(() => void runOrgBackground(orgId), wait);
  if (typeof slot.timer.unref === 'function') slot.timer.unref();
  orgPending.set(orgId, slot);
}

async function runOrgBackground(orgId: string): Promise<void> {
  const slot = orgPending.get(orgId);
  orgPending.delete(orgId);
  if (!slot) return;
  invalidateTaskListCachesForOrg(orgId, { refresh: true });
  moduleReadCache.markStaleByPrefix(buildCacheKey(TAB_NS.approvalsPending, orgId, 'scope-all'), { refresh: true });
  await moduleReadCache.whenIdle(ORG_IDLE_WAIT_MS);
  // Coarse, entity-less events: other users just refresh their lists from the warm cache.
  const seen = new Set<string>();
  for (const e of slot.events.values()) {
    if (seen.has(e.type)) continue;
    seen.add(e.type);
    sseService.emitToOrgExcept(orgId, slot.notified, {
      type: e.type,
      entity: e.entity,
      actorId: slot.actorId,
      meta: { background: true },
    });
  }
}

// ── Entry point ────────────────────────────────────────────────────────────────

/** Call on a finished 2xx write. Returns immediately; the heavy parts run in the background. */
export function handleWrite(ctx: WriteContext): void {
  const { path, method, orgId, actorId } = ctx;
  const id = ctx.entityId ?? ctx.createdId;

  if (path.startsWith('/api/notifications')) {
    invalidateNotifUnreadForUser(actorId);
    return;
  }
  if (path.startsWith('/api/documents') || path.startsWith('/api/meetings')) {
    invalidateDocInvitationsForOrg(orgId);
    invalidateTaskCachesForUser(orgId, actorId);
    moduleReadCache.markStaleByPrefix(`${TAB_NS.approvalsCount}:`, { refresh: true });
    moduleReadCache.markStaleByPrefix(`${buildCacheKey(TAB_NS.taskCounts, orgId)}:`, { refresh: true });
    return;
  }
  if (!isFanoutPath(path)) return;

  // 1. Writer — immediately. Shared task rows first: one task when the URL names it
  //    (deletes can change parents / children, so those clear all), else all of them.
  const upper = method.toUpperCase();
  if (path.startsWith('/api/tasks/') && isId(ctx.entityId) && upper !== 'DELETE') {
    clearTaskRow(ctx.entityId);
  } else if (!(path === '/api/tasks' && upper === 'POST')) {
    clearAllTaskRows();
  }
  invalidateTaskCachesForUser(orgId, actorId);

  if (startsWithAny(path, VISIBILITY_PATHS)) {
    invalidateTaskAccessForOrg(orgId);
    if (orgId) scheduleOrgBackground(orgId, [actorId], [{ type: 'task.updated', entity: 'task' }], actorId);
    return;
  }

  const events = startsWithAny(path, TASK_PATHS)
    ? taskEventsFor(path, method.toUpperCase(), ctx.entityId)
    : [{ type: 'task.updated' as SseEventType, entity: 'task' }];

  if (path.startsWith('/api/tasks') || path.startsWith('/api/approvals')) {
    // Denage / verify tasks move snag status too; boards reload lazily on next view.
    moduleReadCache.markStaleByPrefix(SNAG_PROJECT_PREFIX);
  }

  // 2. People it is about — off the request path, then targeted events.
  void (async () => {
    const audience = ctx.preResolved ? await ctx.preResolved : await resolveAudience(path, id);
    if (!audience.userIds.length && ctx.createdId && ctx.createdId !== ctx.entityId) {
      const created = await resolveAudience(path, ctx.createdId);
      audience.userIds.push(...created.userIds);
      audience.snagProjectId ??= created.snagProjectId;
    }
    if (audience.snagProjectId) moduleReadCache.delete(snagProjectCacheKey(audience.snagProjectId));

    const concerned = new Set<string>([actorId, ...audience.userIds]);
    for (const uid of concerned) {
      if (uid !== actorId) invalidateTaskCachesForUser(orgId, uid);
    }
    queueUserEvents(concerned, events, orgId, actorId, ctx.meta);

    // 3. Everyone else — gradually.
    if (orgId) scheduleOrgBackground(orgId, concerned, events, actorId);
  })().catch((err) => console.warn('[write-fanout] failed', (err as Error)?.message));
}
