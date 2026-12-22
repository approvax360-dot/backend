import { Response } from 'express';
import { AuthRequestWithContext } from '../middleware/authPipeline';
import { buildAuthorizedContext } from '../middleware/authorizedContext';
import {
  approvalAttentionProvider,
  approvalCountProvider,
} from '../information/providers/approval/ApprovalAttentionProvider';
import { APPROVAL_ATTENTION_CONTRACT } from '../information/contracts/approvalAttention.contract';
import type { ApprovalAttentionType } from '../information/contracts/approvalAttention.contract';
import { resolveViewScope } from '../utils/viewScope';

function resolveContext(req: AuthRequestWithContext) {
  return req.authorizedContext ?? buildAuthorizedContext(req);
}

export async function getApprovalCount(req: AuthRequestWithContext, res: Response): Promise<void> {
  try {
    const ctx = resolveContext(req);
    const result = await approvalCountProvider.getCount(ctx);
    res.json(result);
  } catch (error) {
    console.error('[getApprovalCount]', error);
    res.status(500).json({ error: 'Failed to fetch approval count' });
  }
}

export async function getApprovalPending(req: AuthRequestWithContext, res: Response): Promise<void> {
  try {
    const ctx = resolveContext(req);
    const scoped = resolveViewScope(req.query.scope, ctx);
    if ('error' in scoped) {
      res.status(scoped.status).json({ error: scoped.error });
      return;
    }
    const limit = parseInt(String(req.query.limit ?? APPROVAL_ATTENTION_CONTRACT.defaultPageSize), 10);
    const cursor = req.query.cursor ? String(req.query.cursor) : null;
    const typesParam = req.query.types ? String(req.query.types) : undefined;
    const types = typesParam
      ? (typesParam.split(',').filter(Boolean) as ApprovalAttentionType[])
      : undefined;

    const result = await approvalAttentionProvider.getPending(ctx, {
      limit,
      cursor,
      types,
      scope: scoped.scope,
    });
    res.json(result);
  } catch (error) {
    console.error('[getApprovalPending]', error);
    res.status(500).json({ error: 'Failed to fetch pending approvals' });
  }
}

export async function getApprovalHistory(req: AuthRequestWithContext, res: Response): Promise<void> {
  try {
    const ctx = resolveContext(req);
    const scoped = resolveViewScope(req.query.scope, ctx);
    if ('error' in scoped) {
      res.status(scoped.status).json({ error: scoped.error });
      return;
    }
    const limit = parseInt(String(req.query.limit ?? APPROVAL_ATTENTION_CONTRACT.defaultPageSize), 10);
    const cursor = req.query.cursor ? String(req.query.cursor) : null;
    const status = req.query.status ? String(req.query.status) : undefined;

    const result = await approvalAttentionProvider.getHistory(ctx, {
      status,
      limit,
      cursor,
      scope: scoped.scope,
    });
    res.json(result);
  } catch (error) {
    console.error('[getApprovalHistory]', error);
    res.status(500).json({ error: 'Failed to fetch approval history' });
  }
}
