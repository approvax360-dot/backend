import express, { Response } from 'express';
import prisma from '../database';
import { authenticate, AuthRequest } from '../middleware/auth';
import { sseService } from '../services/sseService';
import { verifyAuthToken } from '../utils/jwt';

const router = express.Router();

/**
 * POST /api/events/ticket
 * Issues a single-use 60-second SSE connection ticket for browser EventSource.
 */
router.post('/ticket', authenticate, (req: AuthRequest, res: Response) => {
  const userId = req.user?.userId || req.user?.id;
  if (!userId) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  const orgId = req.user?.organizationId || req.organizationId;
  const issued = sseService.issueTicket(userId, orgId);
  res.json(issued);
});

/**
 * GET /api/events/stream
 * Long-lived Server-Sent Events stream.
 * Authenticates via:
 *   1. Authorization: Bearer <jwt>  (Flutter mobile / fetch clients)
 *   2. ?ticket=<single-use-ticket>  (Browser native EventSource)
 */
router.get('/stream', async (req: AuthRequest, res: Response) => {
  let userId: string | undefined;
  let orgId: string | undefined;

  const ticket = typeof req.query.ticket === 'string' ? req.query.ticket.trim() : '';
  if (ticket) {
    const consumed = sseService.consumeTicket(ticket);
    if (!consumed) {
      res.status(401).json({ error: 'Invalid or expired SSE ticket' });
      return;
    }
    userId = consumed.userId;
    orgId = consumed.orgId;
  } else {
    const authHeader = req.headers.authorization;
    const bearer =
      authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.substring(7).trim()
        : '';
    if (!bearer) {
      res.status(401).json({ error: 'Authentication required for event stream' });
      return;
    }
    const payload = verifyAuthToken(bearer);
    if (!payload) {
      res.status(401).json({ error: 'Invalid token' });
      return;
    }
    const user = await prisma.user.findUnique({
      where: { id: payload.userId },
      select: {
        id: true,
        active: true,
        tokenVersion: true,
        organizationId: true,
      },
    });
    if (!user || !user.active || (user.tokenVersion ?? 0) !== (payload.tv ?? 0)) {
      res.status(401).json({ error: 'Session invalid or expired' });
      return;
    }
    userId = user.id;
    orgId = user.organizationId ?? undefined;
  }

  sseService.addClient(req, res, { userId, orgId });
});

/**
 * GET /api/events/stats
 * Lightweight observability endpoint for active SSE connections.
 */
router.get('/stats', authenticate, (_req: AuthRequest, res: Response) => {
  res.json(sseService.getStats());
});

export default router;
