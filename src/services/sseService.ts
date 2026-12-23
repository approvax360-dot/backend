import crypto from 'crypto';
import type { Request, Response } from 'express';
import prisma from '../database';

export type SseEventType =
  | 'task.created'
  | 'task.updated'
  | 'task.deleted'
  | 'task.commented'
  | 'approval.created'
  | 'approval.updated'
  | 'notification.created'
  | 'notification.read'
  | 'badge.updated'
  | 'broadcast.published'
  | 'meeting.updated'
  | 'cheque.updated'
  | 'reminder.updated'
  | 'infodesk.updated'
  | 'note.updated'
  | 'personal_task.updated'
  | 'dashboard.refresh';

export interface SseEventEnvelope {
  eventId: string;
  type: SseEventType;
  entity: string;
  entityId?: string;
  orgId?: string;
  actorId?: string;
  timestamp: string;
  meta?: Record<string, unknown>;
}

export interface SseClient {
  id: string;
  userId: string;
  orgId?: string;
  res: Response;
  heartbeat: NodeJS.Timeout;
  connectedAt: number;
}

interface SseTicketEntry {
  userId: string;
  orgId?: string;
  expiresAt: number;
}

const HEARTBEAT_INTERVAL_MS = 25_000;
const TICKET_TTL_MS = 60_000;
const DB_NOTIF_SYNC_MS = 3_000;

class SseService {
  private readonly clientsByUser = new Map<string, Set<SseClient>>();
  private readonly clientsByOrg = new Map<string, Set<SseClient>>();
  private readonly allClients = new Set<SseClient>();
  private readonly tickets = new Map<string, SseTicketEntry>();
  private readonly emittedNotificationIds = new Set<string>();
  private lastNotifCursor: Date = new Date();
  private dbSyncInFlight = false;

  constructor() {
    // Periodic cleanup for expired unused SSE tickets
    setInterval(() => {
      const now = Date.now();
      for (const [token, entry] of this.tickets.entries()) {
        if (entry.expiresAt <= now) {
          this.tickets.delete(token);
        }
      }
      if (this.emittedNotificationIds.size > 500) {
        const keep = Array.from(this.emittedNotificationIds).slice(-250);
        this.emittedNotificationIds.clear();
        for (const id of keep) this.emittedNotificationIds.add(id);
      }
    }, 60_000).unref();

    // Cross-instance notification bridge: detects Notification rows written to the
    // shared PostgreSQL DB by other server instances (e.g. Render production web)
    // and fans them out over SSE to currently connected users. Zero queries when idle.
    setInterval(() => {
      void this.syncExternalNotifications();
    }, DB_NOTIF_SYNC_MS).unref();
  }

  markNotificationEmitted(notificationId: string): void {
    if (notificationId) {
      this.emittedNotificationIds.add(notificationId);
    }
  }

  private async syncExternalNotifications(): Promise<void> {
    if (this.dbSyncInFlight || this.clientsByUser.size === 0) return;
    this.dbSyncInFlight = true;
    try {
      const userIds = Array.from(this.clientsByUser.keys());
      // Small 2s overlap window guards against DB clock jitter; deduplicated by ID.
      const since = new Date(this.lastNotifCursor.getTime() - 2_000);
      const rows = await prisma.notification.findMany({
        where: {
          userId: { in: userIds },
          createdAt: { gt: since },
        },
        orderBy: { createdAt: 'asc' },
        take: 30,
        select: {
          id: true,
          userId: true,
          type: true,
          title: true,
          message: true,
          link: true,
          metadata: true,
          createdAt: true,
        },
      });

      for (const n of rows) {
        if (n.createdAt > this.lastNotifCursor) {
          this.lastNotifCursor = n.createdAt;
        }
        if (this.emittedNotificationIds.has(n.id)) continue;
        this.emittedNotificationIds.add(n.id);

        let taskId: string | null = null;
        if (n.metadata) {
          try {
            const parsed = JSON.parse(n.metadata);
            if (parsed && typeof parsed.taskId === 'string') {
              taskId = parsed.taskId;
            }
          } catch {
            // ignore non-JSON metadata
          }
        }

        const shortMessage =
          n.message && n.message.length > 180
            ? `${n.message.slice(0, 177)}...`
            : n.message || '';

        console.log(
          `[SSE] Cross-instance notification -> user=${n.userId} type=${n.type} title="${n.title}"`,
        );

        this.emitToUser(n.userId, {
          type: 'notification.created',
          entity: 'notification',
          entityId: n.id,
          meta: {
            notificationType: n.type,
            title: n.title,
            message: shortMessage,
            link: n.link ?? null,
            taskId,
            source: 'external',
          },
        });
        this.emitToUser(n.userId, {
          type: 'badge.updated',
          entity: 'badge',
        });
      }
    } catch {
      // Transient DB error; will retry next tick
    } finally {
      this.dbSyncInFlight = false;
    }
  }

  /**
   * Issue a single-use short-lived ticket so browser EventSource can connect
   * without placing long-lived JWT tokens in query strings.
   */
  issueTicket(userId: string, orgId?: string): { ticket: string; expiresIn: number } {
    const ticket = crypto.randomBytes(24).toString('hex');
    this.tickets.set(ticket, {
      userId,
      orgId,
      expiresAt: Date.now() + TICKET_TTL_MS,
    });
    return { ticket, expiresIn: Math.floor(TICKET_TTL_MS / 1000) };
  }

  consumeTicket(ticket: string): { userId: string; orgId?: string } | null {
    const entry = this.tickets.get(ticket);
    if (!entry) return null;
    this.tickets.delete(ticket);
    if (entry.expiresAt <= Date.now()) return null;
    return { userId: entry.userId, orgId: entry.orgId };
  }

  /**
   * Upgrade an HTTP request into a long-lived SSE stream with 25s heartbeats
   * and automatic cleanup when the client disconnects.
   */
  addClient(
    req: Request,
    res: Response,
    identity: { userId: string; orgId?: string },
  ): SseClient {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.status(200);
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    // Disable request/socket idle timeout for long-lived event streams
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    req.socket.setKeepAlive(true);

    const id = `sse_${crypto.randomBytes(8).toString('hex')}`;
    const heartbeat = setInterval(() => {
      this.writeRaw(res, ': ping\n\n');
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();

    const client: SseClient = {
      id,
      userId: identity.userId,
      orgId: identity.orgId,
      res,
      heartbeat,
      connectedAt: Date.now(),
    };

    if (this.allClients.size === 0) {
      this.lastNotifCursor = new Date();
    }
    this.allClients.add(client);

    let userSet = this.clientsByUser.get(identity.userId);
    if (!userSet) {
      userSet = new Set();
      this.clientsByUser.set(identity.userId, userSet);
    }
    userSet.add(client);

    if (identity.orgId) {
      let orgSet = this.clientsByOrg.get(identity.orgId);
      if (!orgSet) {
        orgSet = new Set();
        this.clientsByOrg.set(identity.orgId, orgSet);
      }
      orgSet.add(client);
    }

    // Initial connection acknowledgement frame
    this.writeRaw(
      res,
      `retry: 3000\nevent: connected\ndata: ${JSON.stringify({
        clientId: id,
        userId: identity.userId,
        orgId: identity.orgId ?? null,
        timestamp: new Date().toISOString(),
      })}\n\n`,
    );

    req.on('close', () => {
      this.removeClient(client);
    });

    return client;
  }

  private removeClient(client: SseClient): void {
    clearInterval(client.heartbeat);
    this.allClients.delete(client);

    const userSet = this.clientsByUser.get(client.userId);
    if (userSet) {
      userSet.delete(client);
      if (userSet.size === 0) {
        this.clientsByUser.delete(client.userId);
      }
    }

    if (client.orgId) {
      const orgSet = this.clientsByOrg.get(client.orgId);
      if (orgSet) {
        orgSet.delete(client);
        if (orgSet.size === 0) {
          this.clientsByOrg.delete(client.orgId);
        }
      }
    }
  }

  createEnvelope(params: {
    type: SseEventType;
    entity: string;
    entityId?: string;
    orgId?: string;
    actorId?: string;
    meta?: Record<string, unknown>;
  }): SseEventEnvelope {
    return {
      eventId: `evt_${crypto.randomBytes(8).toString('hex')}`,
      type: params.type,
      entity: params.entity,
      ...(params.entityId ? { entityId: params.entityId } : {}),
      ...(params.orgId ? { orgId: params.orgId } : {}),
      ...(params.actorId ? { actorId: params.actorId } : {}),
      timestamp: new Date().toISOString(),
      ...(params.meta ? { meta: params.meta } : {}),
    };
  }

  emitToUser(
    userId: string,
    params: {
      type: SseEventType;
      entity: string;
      entityId?: string;
      orgId?: string;
      actorId?: string;
      meta?: Record<string, unknown>;
    },
  ): void {
    const clients = this.clientsByUser.get(userId);
    if (!clients || clients.size === 0) return;
    const envelope = this.createEnvelope(params);
    const frame = this.formatEvent(envelope);
    for (const client of clients) {
      this.writeRaw(client.res, frame);
    }
  }

  emitToUsers(
    userIds: string[],
    params: {
      type: SseEventType;
      entity: string;
      entityId?: string;
      orgId?: string;
      actorId?: string;
      meta?: Record<string, unknown>;
    },
  ): void {
    const unique = new Set(userIds.filter(Boolean));
    if (unique.size === 0) return;
    const envelope = this.createEnvelope(params);
    const frame = this.formatEvent(envelope);
    for (const uid of unique) {
      const clients = this.clientsByUser.get(uid);
      if (!clients) continue;
      for (const client of clients) {
        this.writeRaw(client.res, frame);
      }
    }
  }

  emitToOrg(
    orgId: string | undefined | null,
    params: {
      type: SseEventType;
      entity: string;
      entityId?: string;
      actorId?: string;
      meta?: Record<string, unknown>;
    },
  ): void {
    const targetClients = orgId ? this.clientsByOrg.get(orgId) : this.allClients;
    if (!targetClients || targetClients.size === 0) return;
    const envelope = this.createEnvelope({
      ...params,
      orgId: orgId ?? undefined,
    });
    const frame = this.formatEvent(envelope);
    for (const client of targetClients) {
      this.writeRaw(client.res, frame);
    }
  }

  /** Org broadcast that skips users already sent a targeted event for the same write. */
  emitToOrgExcept(
    orgId: string,
    excludeUserIds: Set<string>,
    params: {
      type: SseEventType;
      entity: string;
      entityId?: string;
      actorId?: string;
      meta?: Record<string, unknown>;
    },
  ): void {
    const targetClients = this.clientsByOrg.get(orgId);
    if (!targetClients || targetClients.size === 0) return;
    const frame = this.formatEvent(this.createEnvelope({ ...params, orgId }));
    for (const client of targetClients) {
      if (excludeUserIds.has(client.userId)) continue;
      this.writeRaw(client.res, frame);
    }
  }

  getStats(): { connections: number; users: number; orgs: number } {
    return {
      connections: this.allClients.size,
      users: this.clientsByUser.size,
      orgs: this.clientsByOrg.size,
    };
  }

  private formatEvent(envelope: SseEventEnvelope): string {
    return `id: ${envelope.eventId}\nevent: ${envelope.type}\ndata: ${JSON.stringify(envelope)}\n\n`;
  }

  private writeRaw(res: Response, chunk: string): void {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(chunk);
      const flushable = res as Response & { flush?: () => void };
      if (typeof flushable.flush === 'function') {
        flushable.flush();
      }
    } catch {
      // Socket closed mid-write; req 'close' handler will clean up.
    }
  }
}

export const sseService = new SseService();
