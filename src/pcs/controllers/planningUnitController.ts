import { Response } from 'express';
import { AuthRequest } from '../../middleware/auth';
import { getUserOrganizationId } from '../../utils/organizationFilter';
import { PcsTenantError } from '../utils/pcsTenant';
import {
  createPlanningUnit,
  deletePlanningUnit,
  getPlanningUnit,
  getPlanningUnitTree,
  reorderPlanningUnits,
  updatePlanningUnit,
} from '../services/planningUnitService';

function requireOrg(req: AuthRequest, res: Response): string | null {
  const orgId = getUserOrganizationId(req);
  if (!orgId) {
    res.status(403).json({ error: 'Organization access required' });
    return null;
  }
  return orgId;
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

export const listTree = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const tree = await getPlanningUnitTree(req.params.projectId, orgId);
    res.json(tree);
  } catch (err) {
    handleError(res, err, 'Failed to list Planning Units');
  }
};

export const getUnit = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const unit = await getPlanningUnit(req.params.id, orgId);
    if (unit.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Planning Unit not found' });
      return;
    }
    res.json(unit);
  } catch (err) {
    handleError(res, err, 'Failed to get Planning Unit');
  }
};

export const createUnit = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const {
      planningUnitTypeId,
      code,
      name,
      parentNodeId,
      sortOrder,
      status,
      metadata,
      externalRef,
      tags,
    } = req.body;

    const unit = await createPlanningUnit({
      organizationId: orgId,
      projectId: req.params.projectId,
      planningUnitTypeId,
      code,
      name,
      parentNodeId,
      sortOrder,
      status,
      metadata,
      externalRef,
      tags,
    });
    res.status(201).json(unit);
  } catch (err) {
    handleError(res, err, 'Failed to create Planning Unit');
  }
};

export const updateUnit = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const existing = await getPlanningUnit(req.params.id, orgId);
    if (existing.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Planning Unit not found' });
      return;
    }
    const unit = await updatePlanningUnit(req.params.id, orgId, req.body);
    res.json(unit);
  } catch (err) {
    handleError(res, err, 'Failed to update Planning Unit');
  }
};

export const deleteUnit = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const existing = await getPlanningUnit(req.params.id, orgId);
    if (existing.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Planning Unit not found' });
      return;
    }
    await deletePlanningUnit(req.params.id, orgId);
    res.status(204).send();
  } catch (err) {
    handleError(res, err, 'Failed to delete Planning Unit');
  }
};

export const reorderUnits = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const { items } = req.body as {
      items: Array<{ id: string; sortOrder: number; parentNodeId?: string | null }>;
    };
    if (!Array.isArray(items)) {
      res.status(400).json({ error: 'items array is required' });
      return;
    }
    const tree = await reorderPlanningUnits(req.params.projectId, orgId, items);
    res.json(tree);
  } catch (err) {
    handleError(res, err, 'Failed to reorder Planning Units');
  }
};
