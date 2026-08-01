import { Response } from 'express';
import { AuthRequest } from '../../middleware/auth';
import { getUserOrganizationId } from '../../utils/organizationFilter';
import { PcsTenantError } from '../utils/pcsTenant';
import {
  createPlanningUnitType,
  deletePlanningUnitType,
  getPlanningUnitType,
  listPlanningUnitTypes,
  updatePlanningUnitType,
} from '../services/planningUnitTypeService';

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

export const listTypes = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const types = await listPlanningUnitTypes(orgId);
    res.json(types);
  } catch (err) {
    handleError(res, err, 'Failed to list Planning Unit types');
  }
};

export const getType = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const type = await getPlanningUnitType(req.params.id, orgId);
    res.json(type);
  } catch (err) {
    handleError(res, err, 'Failed to get Planning Unit type');
  }
};

export const createType = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const { code, name, description, sortOrder, metadata } = req.body;
    const type = await createPlanningUnitType({
      organizationId: orgId,
      code,
      name,
      description,
      sortOrder,
      metadata,
    });
    res.status(201).json(type);
  } catch (err) {
    handleError(res, err, 'Failed to create Planning Unit type');
  }
};

export const updateType = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const type = await updatePlanningUnitType(req.params.id, orgId, req.body);
    res.json(type);
  } catch (err) {
    handleError(res, err, 'Failed to update Planning Unit type');
  }
};

export const deleteType = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    await deletePlanningUnitType(req.params.id, orgId);
    res.status(204).send();
  } catch (err) {
    handleError(res, err, 'Failed to delete Planning Unit type');
  }
};
