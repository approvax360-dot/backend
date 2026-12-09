import { Router, Response } from 'express';
import prisma from '../database';
import { authenticate, AuthRequest, requireRole } from '../middleware/auth';

const router = Router();

const MOBILE_ACTIONS = [
  'MOBILE_SYNC_APPLIED',
  'MOBILE_SYNC_DUPLICATE_SKIPPED',
  'MOBILE_SYNC_CONFLICT_BLOCKED',
  'MOBILE_SYNC_REJECTED',
];

/**
 * GET /api/mobile-audit
 * Admin-only endpoint returning user-wise Mobile App sync/action logs.
 */
router.get(
  '/',
  authenticate,
  requireRole(['admin']),
  async (req: AuthRequest, res: Response) => {
    try {
      const userIdFilter = String(req.query.userId || '').trim();
      const outcomeFilter = String(req.query.outcome || '').trim().toUpperCase();
      const ipFilter = String(req.query.ip || '').trim();
      const search = String(req.query.search || '').trim().toLowerCase();
      const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);

      const actionWhere =
        outcomeFilter && outcomeFilter !== 'ALL'
          ? `MOBILE_SYNC_${outcomeFilter}`
          : undefined;

      const rawLogs = await prisma.auditLog.findMany({
        where: {
          action: actionWhere ? actionWhere : { in: MOBILE_ACTIONS },
          ...(userIdFilter ? { userId: userIdFilter } : {}),
          ...(ipFilter ? { ipAddress: { contains: ipFilter } } : {}),
        },
        include: {
          performedBy: {
            select: {
              id: true,
              name: true,
              email: true,
              role: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
      });

      const parsed = rawLogs
        .map((row) => {
          let details: Record<string, any> = {};
          if (row.details) {
            try {
              details = JSON.parse(row.details);
            } catch {
              details = {};
            }
          }
          const outcome =
            details.outcome ||
            row.action.replace('MOBILE_SYNC_', '');

          return {
            id: row.id,
            action: row.action,
            outcome,
            userId: row.userId || null,
            user: row.performedBy
              ? {
                  id: row.performedBy.id,
                  name: row.performedBy.name,
                  email: row.performedBy.email,
                  role: row.performedBy.role,
                }
              : null,
            ipAddress: row.ipAddress || 'unknown',
            userAgent: row.userAgent || '',
            device: details.device || 'mobile',
            opId: details.opId || null,
            opName: details.opName || `${details.method || ''} ${details.entityType || ''}`.trim(),
            method: details.method || '',
            path: details.path || '',
            entityType: details.entityType || '',
            entityId: details.entityId || null,
            changedKeys: Array.isArray(details.changedKeys) ? details.changedKeys : [],
            statusCode: details.statusCode ?? null,
            durationMs: details.durationMs ?? null,
            clientTimestamp: details.clientTimestamp || null,
            reason: details.reason || null,
            createdAt: row.createdAt.toISOString(),
          };
        })
        .filter((item) => {
          if (!search) return true;
          const hay = [
            item.user?.name,
            item.user?.email,
            item.ipAddress,
            item.opName,
            item.method,
            item.path,
            item.entityType,
            item.entityId,
            item.outcome,
            item.reason,
            item.device,
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          return hay.includes(search);
        });

      // Build user-wise aggregation
      const byUser = new Map<
        string,
        {
          userId: string;
          userName: string;
          userEmail: string;
          userRole: string;
          total: number;
          applied: number;
          duplicatesSkipped: number;
          conflictsBlocked: number;
          rejected: number;
          lastIp: string;
          lastSeenAt: string;
          lastAction: string;
        }
      >();

      const uniqueIps = new Set<string>();
      let applied = 0;
      let duplicatesSkipped = 0;
      let conflictsBlocked = 0;
      let rejected = 0;

      for (const log of parsed) {
        if (log.ipAddress && log.ipAddress !== 'unknown') uniqueIps.add(log.ipAddress);
        if (log.outcome === 'APPLIED') applied++;
        else if (log.outcome === 'DUPLICATE_SKIPPED') duplicatesSkipped++;
        else if (log.outcome === 'CONFLICT_BLOCKED') conflictsBlocked++;
        else rejected++;

        const uid = log.userId || 'unauthenticated';
        const existing = byUser.get(uid);
        if (!existing) {
          byUser.set(uid, {
            userId: uid,
            userName: log.user?.name || 'Unauthenticated / System',
            userEmail: log.user?.email || '-',
            userRole: log.user?.role || '-',
            total: 1,
            applied: log.outcome === 'APPLIED' ? 1 : 0,
            duplicatesSkipped: log.outcome === 'DUPLICATE_SKIPPED' ? 1 : 0,
            conflictsBlocked: log.outcome === 'CONFLICT_BLOCKED' ? 1 : 0,
            rejected:
              log.outcome !== 'APPLIED' &&
              log.outcome !== 'DUPLICATE_SKIPPED' &&
              log.outcome !== 'CONFLICT_BLOCKED'
                ? 1
                : 0,
            lastIp: log.ipAddress,
            lastSeenAt: log.createdAt,
            lastAction: log.opName || log.path,
          });
        } else {
          existing.total++;
          if (log.outcome === 'APPLIED') existing.applied++;
          else if (log.outcome === 'DUPLICATE_SKIPPED') existing.duplicatesSkipped++;
          else if (log.outcome === 'CONFLICT_BLOCKED') existing.conflictsBlocked++;
          else existing.rejected++;
        }
      }

      res.json({
        totals: {
          total: parsed.length,
          applied,
          duplicatesSkipped,
          conflictsBlocked,
          rejected,
          uniqueUsers: byUser.size,
          uniqueIps: uniqueIps.size,
        },
        userSummaries: Array.from(byUser.values()).sort((a, b) => b.total - a.total),
        logs: parsed,
      });
    } catch (error: any) {
      console.error('[mobileAudit] Failed to load mobile audit logs:', error);
      res.status(500).json({ error: 'Failed to load mobile app audit logs' });
    }
  }
);

export default router;
