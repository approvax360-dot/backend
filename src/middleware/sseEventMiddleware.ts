import type { NextFunction, Response } from 'express';
import type { AuthRequest } from './auth';
import { sseService, SseEventType } from '../services/sseService';
import { invalidateServerCachesForWrite } from '../information/cache/tabCache';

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
    rawPath.startsWith('/api/upload')
  ) {
    next();
    return;
  }

  res.on('finish', () => {
    if (res.statusCode < 200 || res.statusCode >= 300) return;
    const actorId = req.user?.userId || req.user?.id;
    const orgId = req.user?.organizationId || req.organizationId;
    if (!actorId) return;

    invalidateServerCachesForWrite(rawPath, orgId, actorId);

    const method = req.method.toUpperCase();
    const clientSource =
      req.headers['x-client-source'] === 'mobile-app' ? 'mobile' : 'web';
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

    // 9. Approvals
    if (rawPath.startsWith('/api/approvals')) {
      const entityId = extractEntityId(rawPath, '/api/approvals');
      emitOrg('approval.updated', 'approval', entityId);
      emitOrg('badge.updated', 'badge');
      emitOrg('dashboard.refresh', 'dashboard');
      return;
    }

    // 10. Tasks, Subtasks, Checklists
    if (
      rawPath.startsWith('/api/tasks') ||
      rawPath.startsWith('/api/subtasks')
    ) {
      const prefix = rawPath.startsWith('/api/tasks')
        ? '/api/tasks'
        : '/api/subtasks';
      const entityId = extractEntityId(rawPath, prefix);

      if (rawPath.includes('/comments')) {
        emitOrg('task.commented', 'task', entityId);
        return;
      }

      if (
        rawPath.includes('/approve') ||
        rawPath.includes('/reject') ||
        rawPath.includes('/resubmit') ||
        rawPath.includes('/complete') ||
        rawPath.includes('/forward') ||
        rawPath.includes('/due-date')
      ) {
        emitOrg('approval.updated', 'approval', entityId);
        emitOrg('task.updated', 'task', entityId);
        emitOrg('badge.updated', 'badge');
        emitOrg('dashboard.refresh', 'dashboard');
        return;
      }

      if (method === 'POST' && !entityId) {
        emitOrg('task.created', 'task');
      } else if (method === 'DELETE') {
        emitOrg('task.deleted', 'task', entityId);
      } else {
        emitOrg('task.updated', 'task', entityId);
      }
      emitOrg('badge.updated', 'badge');
      emitOrg('dashboard.refresh', 'dashboard');
    }
  });

  next();
}
