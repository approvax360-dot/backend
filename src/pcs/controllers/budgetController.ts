import { Response } from 'express';
import { AuthRequest } from '../../middleware/auth';
import { getUserOrganizationId } from '../../utils/organizationFilter';
import { PcsTenantError } from '../utils/pcsTenant';
import {
  createActualSpend,
  createBudgetLine,
  deleteBudgetLine,
  getActualSpend,
  getBudgetLine,
  getBudgetSummary,
  listActualSpends,
  listBudgetLines,
  updateBudgetLine,
} from '../services/budgetService';

function requireOrg(req: AuthRequest, res: Response): string | null {
  const orgId = getUserOrganizationId(req);
  if (!orgId) {
    res.status(403).json({ error: 'Organization access required' });
    return null;
  }
  return orgId;
}

function requireUserId(req: AuthRequest, res: Response): string | null {
  const userId = req.user?.userId ?? req.user?.id;
  if (!userId) {
    res.status(401).json({ error: 'Authentication required' });
    return null;
  }
  return userId;
}

function handleError(res: Response, err: unknown, fallback: string): void {
  if (err instanceof PcsTenantError) {
    const status = err.code === 'NOT_FOUND' ? 404 : 403;
    res.status(status).json({ error: err.message });
    return;
  }
  console.error(fallback, err);
  res.status(500).json({ error: fallback });
}

export const listLines = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const allocatableType = req.query.allocatableType as string | undefined;
    const allocatableId = req.query.allocatableId as string | undefined;
    res.json(
      await listBudgetLines(req.params.projectId, orgId, { allocatableType, allocatableId })
    );
  } catch (err) {
    handleError(res, err, 'Failed to list budget lines');
  }
};

export const getLine = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const line = await getBudgetLine(req.params.id, orgId);
    if (line.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Budget line not found' });
      return;
    }
    res.json(line);
  } catch (err) {
    handleError(res, err, 'Failed to get budget line');
  }
};

export const createLine = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const line = await createBudgetLine({
      organizationId: orgId,
      projectId: req.params.projectId,
      ...req.body,
    });
    res.status(201).json(line);
  } catch (err) {
    handleError(res, err, 'Failed to create budget line');
  }
};

export const updateLine = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const existing = await getBudgetLine(req.params.id, orgId);
    if (existing.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Budget line not found' });
      return;
    }
    res.json(await updateBudgetLine(req.params.id, orgId, req.body));
  } catch (err) {
    handleError(res, err, 'Failed to update budget line');
  }
};

export const deleteLine = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const existing = await getBudgetLine(req.params.id, orgId);
    if (existing.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Budget line not found' });
      return;
    }
    await deleteBudgetLine(req.params.id, orgId);
    res.status(204).send();
  } catch (err) {
    handleError(res, err, 'Failed to delete budget line');
  }
};

export const budgetSummary = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const { allocatableType, allocatableId } = req.query as {
      allocatableType?: string;
      allocatableId?: string;
    };
    if (!allocatableType || !allocatableId) {
      res.status(400).json({ error: 'allocatableType and allocatableId are required' });
      return;
    }
    res.json(
      await getBudgetSummary(req.params.projectId, orgId, allocatableType, allocatableId)
    );
  } catch (err) {
    handleError(res, err, 'Failed to get budget summary');
  }
};

export const listSpends = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    res.json(
      await listActualSpends(req.params.projectId, orgId, {
        workfrontId: req.query.workfrontId as string | undefined,
        budgetLineId: req.query.budgetLineId as string | undefined,
        workPackageInstanceId: req.query.workPackageInstanceId as string | undefined,
      })
    );
  } catch (err) {
    handleError(res, err, 'Failed to list actual spend');
  }
};

export const createSpend = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const userId = requireUserId(req, res);
    if (!userId) return;

    const spend = await createActualSpend({
      organizationId: orgId,
      projectId: req.params.projectId,
      reportedById: userId,
      ...req.body,
    });
    res.status(201).json(spend);
  } catch (err) {
    handleError(res, err, 'Failed to create actual spend');
  }
};

export const getSpend = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const spend = await getActualSpend(req.params.id, orgId);
    if (spend.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Actual spend record not found' });
      return;
    }
    res.json(spend);
  } catch (err) {
    handleError(res, err, 'Failed to get actual spend');
  }
};
