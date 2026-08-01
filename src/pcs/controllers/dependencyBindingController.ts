import { Response } from 'express';
import { AuthRequest } from '../../middleware/auth';
import { getUserOrganizationId } from '../../utils/organizationFilter';
import { PcsTenantError } from '../utils/pcsTenant';
import { PcsDependencyEntityType } from '../services/dependencyEngine';
import {
  createDependencyBinding,
  deleteDependencyBinding,
  evaluateEntityDependencies,
  getDependencyBinding,
  listDependencyBindings,
  updateDependencyBinding,
} from '../services/dependencyBindingService';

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

export const listBindings = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    res.json(await listDependencyBindings(req.params.projectId, orgId));
  } catch (err) {
    handleError(res, err, 'Failed to list Dependency Links');
  }
};

export const getBinding = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const binding = await getDependencyBinding(req.params.id, orgId);
    if (binding.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Dependency Link not found' });
      return;
    }
    res.json(binding);
  } catch (err) {
    handleError(res, err, 'Failed to get Dependency Link');
  }
};

export const createBinding = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const binding = await createDependencyBinding({
      organizationId: orgId,
      projectId: req.params.projectId,
      ...req.body,
    });
    res.status(201).json(binding);
  } catch (err) {
    handleError(res, err, 'Failed to create Dependency Link');
  }
};

export const updateBinding = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const existing = await getDependencyBinding(req.params.id, orgId);
    if (existing.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Dependency Link not found' });
      return;
    }
    res.json(await updateDependencyBinding(req.params.id, orgId, req.body));
  } catch (err) {
    handleError(res, err, 'Failed to update Dependency Link');
  }
};

export const deleteBinding = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const existing = await getDependencyBinding(req.params.id, orgId);
    if (existing.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Dependency Link not found' });
      return;
    }
    await deleteDependencyBinding(req.params.id, orgId);
    res.status(204).send();
  } catch (err) {
    handleError(res, err, 'Failed to delete Dependency Link');
  }
};

export const evaluateInstanceDependencies = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const result = await evaluateEntityDependencies(
      req.params.projectId,
      orgId,
      'work_package_instance',
      req.params.id
    );
    res.json(result);
  } catch (err) {
    handleError(res, err, 'Failed to evaluate dependencies');
  }
};

export const evaluateProjectEntity = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const { entityType, entityId } = req.body as {
      entityType?: PcsDependencyEntityType;
      entityId?: string;
    };
    if (!entityType || !entityId) {
      res.status(400).json({ error: 'entityType and entityId are required' });
      return;
    }
    if (entityType !== 'work_package_instance' && entityType !== 'work_item') {
      res.status(400).json({ error: 'entityType must be work_package_instance or work_item' });
      return;
    }
    const result = await evaluateEntityDependencies(
      req.params.projectId,
      orgId,
      entityType,
      entityId
    );
    res.json(result);
  } catch (err) {
    handleError(res, err, 'Failed to evaluate dependencies');
  }
};
