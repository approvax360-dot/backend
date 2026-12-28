import { Request, Response, NextFunction } from 'express';
import prisma from '../database';
import { verifyAuthToken } from '../utils/jwt';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// In-memory idempotency cache: `${userId}:${opId}` -> timestamp (24h TTL, bounded to 10k entries)
const recentOps = new Map<string, number>();
const OP_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CACHED_OPS = 10_000;

function extractClientIp(req: Request): string {
  const xff = req.headers['x-forwarded-for'];
  const raw =
    (Array.isArray(xff) ? xff[0] : typeof xff === 'string' ? xff.split(',')[0] : '') ||
    req.ip ||
    req.socket?.remoteAddress ||
    'unknown';
  return raw.trim().replace(/^::ffff:/, '');
}

function extractUserIdFromJwt(req: Request): string | null {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return null;
  try {
    const payload = verifyAuthToken(auth.substring(7));
    return (payload as any)?.userId || (payload as any)?.id || null;
  } catch {
    return null;
  }
}

function parseEntityFromPath(path: string): { entityType: string; entityId: string | null } {
  const clean = path.split('?')[0].replace(/^\/api\//, '');
  const parts = clean.split('/').filter(Boolean);
  const entityType = parts[0] || 'unknown';
  const candidate = parts[1];
  const entityId =
    candidate &&
    !['summary', 'my', 'dashboard', 'checklist', 'comments', 'acknowledge', 'resubmit'].includes(
      candidate
    )
      ? candidate
      : null;
  return { entityType, entityId };
}

function safeChangedKeys(body: unknown): string[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const sensitive = new Set(['password', 'token', 'secret', 'refreshToken']);
  return Object.keys(body as Record<string, unknown>)
    .filter((k) => !sensitive.has(k))
    .slice(0, 20);
}

function rememberOp(cacheKey: string): void {
  const now = Date.now();
  if (recentOps.size >= MAX_CACHED_OPS) {
    const cutoff = now - OP_TTL_MS;
    for (const [k, ts] of recentOps) {
      if (ts < cutoff) recentOps.delete(k);
    }
    if (recentOps.size >= MAX_CACHED_OPS) {
      const first = recentOps.keys().next().value;
      if (first) recentOps.delete(first);
    }
  }
  recentOps.set(cacheKey, now);
}

async function writeMobileAudit(params: {
  action:
    | 'MOBILE_SYNC_APPLIED'
    | 'MOBILE_SYNC_DUPLICATE_SKIPPED'
    | 'MOBILE_SYNC_CONFLICT_BLOCKED'
    | 'MOBILE_SYNC_REJECTED';
  userId: string | null;
  ipAddress: string;
  userAgent: string;
  details: Record<string, unknown>;
}): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        action: params.action,
        userId: params.userId || undefined,
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
        details: JSON.stringify(params.details),
      },
    });
  } catch (err) {
    console.warn('[mobileSyncGuard] Failed to persist audit log:', (err as Error)?.message);
  }
}

/**
 * Server-side safety checkpoints & user-wise audit logger for Mobile App writes.
 * Activates on mutating requests with `X-Client-Source: mobile-app`.
 */
export const mobileSyncGuard = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  const source = String(req.headers['x-client-source'] || '').toLowerCase();
  if (source !== 'mobile-app' || !MUTATING_METHODS.has(req.method.toUpperCase())) {
    next();
    return;
  }
  // Location batches are frequent and store their own records with idempotent IDs.
  if ((req.originalUrl || req.url || '').split('?')[0] === '/api/attendance/sync') {
    next();
    return;
  }

  const startedAt = Date.now();
  const ipAddress = extractClientIp(req);
  const userAgent = String(req.headers['user-agent'] || '');
  const device = String(req.headers['x-client-device'] || 'mobile');
  const opId = String(req.headers['x-client-op-id'] || '').trim();
  const opName = String(req.headers['x-client-op-name'] || '').trim();
  const clientTimestamp = String(req.headers['x-client-timestamp'] || '').trim();
  const baseUpdatedAtRaw = String(req.headers['x-client-base-updated-at'] || '').trim();

  const userId = (req as any).user?.userId || extractUserIdFromJwt(req);
  const fullPath = req.originalUrl || req.url;
  const { entityType, entityId } = parseEntityFromPath(fullPath);
  const changedKeys = safeChangedKeys(req.body);

  // Skip destructive-payload / idempotency blocks on auth routes (still audited on finish)
  const isAuthRoute = fullPath.startsWith('/api/auth');

  // Checkpoint 1: Idempotency / duplicate replay guard
  if (!isAuthRoute && opId && userId) {
    const cacheKey = `${userId}:${opId}`;
    const seenTs = recentOps.get(cacheKey);
    if (seenTs && Date.now() - seenTs < OP_TTL_MS) {
      await writeMobileAudit({
        action: 'MOBILE_SYNC_DUPLICATE_SKIPPED',
        userId,
        ipAddress,
        userAgent,
        details: {
          source: 'mobile-app',
          device,
          opId,
          opName: opName || `${req.method} ${entityType}`,
          method: req.method,
          path: fullPath,
          entityType,
          entityId,
          changedKeys,
          statusCode: 200,
          outcome: 'DUPLICATE_SKIPPED',
          clientTimestamp,
          durationMs: Date.now() - startedAt,
          reason: 'Idempotent replay blocked (opId already applied)',
        },
      });
      res.status(200).json({
        skipped: true,
        duplicate: true,
        opId,
        message: 'Operation already applied on server',
      });
      return;
    }
  }

  // Checkpoint 2: Prevent accidental empty PATCH/PUT overwrite
  if (
    !isAuthRoute &&
    (req.method === 'PATCH' || req.method === 'PUT') &&
    ['tasks', 'personal-tasks', 'notes'].includes(entityType) &&
    entityId &&
    changedKeys.length === 0
  ) {
    await writeMobileAudit({
      action: 'MOBILE_SYNC_REJECTED',
      userId,
      ipAddress,
      userAgent,
      details: {
        source: 'mobile-app',
        device,
        opId: opId || null,
        opName: opName || `${req.method} ${entityType}`,
        method: req.method,
        path: fullPath,
        entityType,
        entityId,
        changedKeys,
        statusCode: 400,
        outcome: 'REJECTED',
        clientTimestamp,
        durationMs: Date.now() - startedAt,
        reason: 'Empty update payload blocked by sync guard',
      },
    });
    res.status(400).json({
      error: 'Empty update payload rejected by sync guard',
      code: 'EMPTY_SYNC_PAYLOAD',
    });
    return;
  }

  // Checkpoint 3: Optimistic concurrency check for stale offline task updates
  if (
    !isAuthRoute &&
    req.method === 'PATCH' &&
    entityType === 'tasks' &&
    entityId &&
    baseUpdatedAtRaw
  ) {
    const clientBase = new Date(baseUpdatedAtRaw);
    if (!Number.isNaN(clientBase.getTime())) {
      try {
        const existing = await prisma.task.findUnique({
          where: { id: entityId },
          select: { updatedAt: true },
        });
        if (existing && existing.updatedAt.getTime() - clientBase.getTime() > 2000) {
          await writeMobileAudit({
            action: 'MOBILE_SYNC_CONFLICT_BLOCKED',
            userId,
            ipAddress,
            userAgent,
            details: {
              source: 'mobile-app',
              device,
              opId: opId || null,
              opName: opName || 'update_task',
              method: req.method,
              path: fullPath,
              entityType,
              entityId,
              changedKeys,
              statusCode: 409,
              outcome: 'CONFLICT_BLOCKED',
              clientTimestamp,
              baseUpdatedAt: baseUpdatedAtRaw,
              serverUpdatedAt: existing.updatedAt.toISOString(),
              durationMs: Date.now() - startedAt,
              reason: 'Stale offline edit blocked (server record is newer)',
            },
          });
          res.status(409).json({
            error: 'Task was modified more recently on the server. Refresh before retrying.',
            code: 'SYNC_CONFLICT',
            serverUpdatedAt: existing.updatedAt.toISOString(),
          });
          return;
        }
      } catch {
        // Non-ObjectId or lookup error — let controller validate normally
      }
    }
  }

  // Checkpoint 4: Record audit log when response completes
  res.on('finish', () => {
    const statusCode = res.statusCode;
    const ok = statusCode >= 200 && statusCode < 300;
    const effectiveUserId = (req as any).user?.userId || userId;

    if (ok && opId && effectiveUserId && !isAuthRoute) {
      rememberOp(`${effectiveUserId}:${opId}`);
    }

    const action = ok
      ? 'MOBILE_SYNC_APPLIED'
      : statusCode === 409
      ? 'MOBILE_SYNC_CONFLICT_BLOCKED'
      : 'MOBILE_SYNC_REJECTED';

    void writeMobileAudit({
      action,
      userId: effectiveUserId,
      ipAddress,
      userAgent,
      details: {
        source: 'mobile-app',
        device,
        opId: opId || null,
        opName: opName || `${req.method} ${entityType}`,
        method: req.method,
        path: fullPath,
        entityType,
        entityId,
        changedKeys,
        statusCode,
        outcome: ok ? 'APPLIED' : statusCode === 409 ? 'CONFLICT_BLOCKED' : 'REJECTED',
        clientTimestamp: clientTimestamp || null,
        durationMs: Date.now() - startedAt,
      },
    });
  });

  next();
};
