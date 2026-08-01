import { Response } from 'express';
import { AuthRequest } from '../../middleware/auth';
import { getUserOrganizationId } from '../../utils/organizationFilter';
import { PcsTenantError } from '../utils/pcsTenant';
import {
  createDependencyRule,
  deleteDependencyRule,
  getDependencyRule,
  listDependencyRules,
  updateDependencyRule,
} from '../services/dependencyRuleService';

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

export const listRules = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    res.json(await listDependencyRules(orgId));
  } catch (err) {
    handleError(res, err, 'Failed to list Dependency Rules');
  }
};

export const getRule = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    res.json(await getDependencyRule(req.params.id, orgId));
  } catch (err) {
    handleError(res, err, 'Failed to get Dependency Rule');
  }
};

export const createRule = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const rule = await createDependencyRule({ organizationId: orgId, ...req.body });
    res.status(201).json(rule);
  } catch (err) {
    handleError(res, err, 'Failed to create Dependency Rule');
  }
};

export const updateRule = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    res.json(await updateDependencyRule(req.params.id, orgId, req.body));
  } catch (err) {
    handleError(res, err, 'Failed to update Dependency Rule');
  }
};

export const deleteRule = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    await deleteDependencyRule(req.params.id, orgId);
    res.status(204).send();
  } catch (err) {
    handleError(res, err, 'Failed to delete Dependency Rule');
  }
};
