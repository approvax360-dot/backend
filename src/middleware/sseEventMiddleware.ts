import type { NextFunction, Response } from 'express';
import type { AuthRequest } from './auth';
import { sseService, SseEventType } from '../services/sseService';
import {
  handleWrite,
  isFanoutPath,
  resolveAudience,
  type Audience,
} from '../information/cache/writeFanout';

const ID_SEGMENT = /\/([0-9a-fA-F-]{24,36})(?=\/|$)/;

/** Id of the record a write created, from common response shapes. */
function createdIdFrom(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const b = body as Record<string, any>;
  const id = b.id ?? b.task?.id ?? b.item?.id ?? b.data?.id ?? b.snag?.id;
  return typeof id === 'string' ? id : undefined;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function extractEntityId(path: string, prefix: string): string | undefined {
  const rest = path.slice(prefix.length).replace(/^\/+/, '');
  if (!rest) return undefined;
  const first = rest.split('/')[0];
  if (!first || first.length < 4) return undefined;
  // Skip non-ID action segments
  const skip = new Set([
    'create',
    'list',
    'counts',
    'pending',
    'history',
    'active',
    'inbox',
    'drafts',
    'bulk',
    'import',
    'export',
    'mark-all-read',
    'read-all',
    'focus',
    'calendar',
  ]);
  if (skip.has(first.toLowerCase())) return undefined;
  return first;
}

/**
 * Post-mutation SSE invalidation bridge.
 * Runs strictly on `res.on('finish')` for successful (2xx) mutating requests so
 * events emit AFTER Prisma DB writes commit without risking controller responses.
 */
export function sseEventMiddleware(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): void {
  if (!MUTATING_METHODS.has(req.method.toUpperCase())) {
    next();
    return;
  }

  const rawPath = (req.originalUrl || req.url || '').split('?')[0];
  if (
    rawPath.startsWith('/api/auth') ||
    rawPath.startsWith('/api/events') ||
    rawPath.startsWith('/api/mobile-audit') ||
    rawPath.startsWith('/api/upload') ||
    rawPath.startsWith('/api/attendance')
  ) {
    next();
    return;
  }

  const method = req.method.toUpperCase();
  const urlId = ID_SEGMENT.exec(rawPath)?.[1];
  const fanout = isFanoutPath(rawPath);

  // A delete removes the rows that say who the record concerned — look them up first.
  let preResolved: Promise<Audience> | undefined;
  if (fanout && method === 'DELETE' && urlId) {
    preResolved = resolveAudience(rawPath, urlId);
  }

  let responseBody: unknown;
  if (fanout && method === 'POST') {
    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      responseBody = body;
      return originalJson(body);
    }) as typeof res.json;
  }

  res.on('finish', () => {
    if (res.statusCode < 200 || res.statusCode >= 300) return;
    const actorId = req.user?.userId || req.user?.id;
    const orgId = req.user?.organizationId || req.organizationId;
    if (!actorId) return;

    const clientSource =
      req.headers['x-client-source'] === 'mobile-app' ? 'mobile' : 'web';

    handleWrite({
      path: rawPath,
      method,
      orgId,
      actorId,
      entityId: urlId,
      createdId: createdIdFrom(responseBody),
      preResolved,
      meta: { source: clientSource },
    });
    // Task / subtask / approval writes are announced by writeFanout
    // (targeted first, the rest of the org later in one batch).
    if (
      rawPath.startsWith('/api/tasks') ||
      rawPath.startsWith('/api/subtasks') ||
      rawPath.startsWith('/api/approvals')
    ) {
      return;
    }

    const rawBody = req.body && typeof req.body === 'object' ? req.body : {};
    const rawTitle =
      typeof rawBody.title === 'string'
        ? rawBody.title.trim()
        : typeof rawBody.name === 'string'
          ? rawBody.name.trim()
          : typeof rawBody.subject === 'string'
            ? rawBody.subject.trim()
            : '';
    const baseMeta: Record<string, unknown> = {
      source: clientSource,
      ...(rawTitle ? { title: rawTitle.slice(0, 120) } : {}),
    };

    const emitOrg = (
      type: SseEventType,
      entity: string,
      entityId?: string,
    ) => {
      sseService.emitToOrg(orgId, {
        type,
        entity,
        entityId,
        actorId,
        meta: baseMeta,
      });
    };

    // 1. Personal Tasks (strictly private to user)
    if (rawPath.startsWith('/api/personal-tasks')) {
      const entityId = extractEntityId(rawPath, '/api/personal-tasks');
      sseService.emitToUser(actorId, {
        type: 'personal_task.updated',
        entity: 'personal_task',
        entityId,
        orgId,
        actorId,
      });
      return;
    }

    // 2. Notes (shared notes affect collaborators in org)
    if (rawPath.startsWith('/api/notes')) {
      const entityId = extractEntityId(rawPath, '/api/notes');
      emitOrg('note.updated', 'note', entityId);
      return;
    }

    // 3. Notifications (mark read / clear)
    if (rawPath.startsWith('/api/notifications')) {
      const entityId = extractEntityId(rawPath, '/api/notifications');
      sseService.emitToUser(actorId, {
        type: 'notification.read',
        entity: 'notification',
        entityId,
        orgId,
        actorId,
      });
      sseService.emitToUser(actorId, {
        type: 'badge.updated',
        entity: 'badge',
        orgId,
        actorId,
      });
      return;
    }

    // 4. Broadcasts
    if (rawPath.startsWith('/api/broadcasts')) {
      const entityId = extractEntityId(rawPath, '/api/broadcasts');
      emitOrg('broadcast.published', 'broadcast', entityId);
      return;
    }

    // 5. Finance / Cheques
    if (rawPath.startsWith('/api/cheques')) {
      const entityId = extractEntityId(rawPath, '/api/cheques');
      emitOrg('cheque.updated', 'cheque', entityId);
      emitOrg('dashboard.refresh', 'dashboard');
      return;
    }

    // 6. InfoDesk
    if (rawPath.startsWith('/api/infodesk')) {
      const entityId = extractEntityId(rawPath, '/api/infodesk');
      emitOrg('infodesk.updated', 'infodesk', entityId);
      emitOrg('badge.updated', 'badge');
      return;
    }

    // 7. Reminders
    if (rawPath.startsWith('/api/reminders')) {
      const entityId = extractEntityId(rawPath, '/api/reminders');
      emitOrg('reminder.updated', 'reminder', entityId);
      emitOrg('badge.updated', 'badge');
      return;
    }

    // 8. Meetings & Documents
    if (rawPath.startsWith('/api/meetings') || rawPath.startsWith('/api/documents')) {
      const prefix = rawPath.startsWith('/api/meetings')
        ? '/api/meetings'
        : '/api/documents';
      const entityId = extractEntityId(rawPath, prefix);
      emitOrg('meeting.updated', 'meeting', entityId);
      if (
        rawPath.includes('/approve') ||
        rawPath.includes('/submit') ||
        rawPath.includes('/invitations')
      ) {
        emitOrg('approval.updated', 'approval', entityId);
        emitOrg('badge.updated', 'badge');
      }
      return;
    }
  });

  next();
}
