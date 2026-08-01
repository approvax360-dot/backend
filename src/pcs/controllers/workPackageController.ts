import { Response } from 'express';
import { AuthRequest } from '../../middleware/auth';
import { getUserOrganizationId } from '../../utils/organizationFilter';
import { PcsTenantError } from '../utils/pcsTenant';
import { PcsLifecycleStatus } from '../types';
import {
  createWorkPackage,
  createWorkPackageInstance,
  deleteWorkPackage,
  deleteWorkPackageInstance,
  getAllowedInstanceTransitions,
  getWorkPackage,
  getWorkPackageInstance,
  listWorkPackageInstances,
  listWorkPackages,
  transitionWorkPackageInstance,
  updateWorkPackage,
  updateWorkPackageInstance,
} from '../services/workPackageService';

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

// --- Org library ---

export const listLibrary = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const packages = await listWorkPackages(orgId);
    res.json(packages);
  } catch (err) {
    handleError(res, err, 'Failed to list Work Packages');
  }
};

export const getLibrary = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const pkg = await getWorkPackage(req.params.id, orgId);
    res.json(pkg);
  } catch (err) {
    handleError(res, err, 'Failed to get Work Package');
  }
};

export const createLibrary = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const pkg = await createWorkPackage({ organizationId: orgId, ...req.body });
    res.status(201).json(pkg);
  } catch (err) {
    handleError(res, err, 'Failed to create Work Package');
  }
};

export const updateLibrary = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const pkg = await updateWorkPackage(req.params.id, orgId, req.body);
    res.json(pkg);
  } catch (err) {
    handleError(res, err, 'Failed to update Work Package');
  }
};

export const deleteLibrary = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    await deleteWorkPackage(req.params.id, orgId);
    res.status(204).send();
  } catch (err) {
    handleError(res, err, 'Failed to delete Work Package');
  }
};

// --- Project instances ---

export const listInstances = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const controlNodeId = req.query.controlNodeId as string | undefined;
    const instances = await listWorkPackageInstances(req.params.projectId, orgId, {
      controlNodeId,
    });
    res.json(instances);
  } catch (err) {
    handleError(res, err, 'Failed to list Work Package instances');
  }
};

export const getInstance = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const instance = await getWorkPackageInstance(req.params.id, orgId);
    if (instance.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Work Package instance not found' });
      return;
    }
    res.json(instance);
  } catch (err) {
    handleError(res, err, 'Failed to get Work Package instance');
  }
};

export const createInstance = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const instance = await createWorkPackageInstance({
      organizationId: orgId,
      projectId: req.params.projectId,
      ...req.body,
    });
    res.status(201).json(instance);
  } catch (err) {
    handleError(res, err, 'Failed to create Work Package instance');
  }
};

export const updateInstance = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const existing = await getWorkPackageInstance(req.params.id, orgId);
    if (existing.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Work Package instance not found' });
      return;
    }
    const instance = await updateWorkPackageInstance(req.params.id, orgId, req.body);
    res.json(instance);
  } catch (err) {
    handleError(res, err, 'Failed to update Work Package instance');
  }
};

export const deleteInstance = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const existing = await getWorkPackageInstance(req.params.id, orgId);
    if (existing.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Work Package instance not found' });
      return;
    }
    await deleteWorkPackageInstance(req.params.id, orgId);
    res.status(204).send();
  } catch (err) {
    handleError(res, err, 'Failed to delete Work Package instance');
  }
};

export const transitionInstance = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const existing = await getWorkPackageInstance(req.params.id, orgId);
    if (existing.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Work Package instance not found' });
      return;
    }

    const { toStatus, hasStartSignal, hasReviewerSignOff, isAdminRollback, rollbackReason, completionThreshold } =
      req.body;

    if (!toStatus) {
      res.status(400).json({ error: 'toStatus is required' });
      return;
    }

    const instance = await transitionWorkPackageInstance(req.params.id, orgId, {
      toStatus: toStatus as PcsLifecycleStatus,
      hasStartSignal,
      hasReviewerSignOff,
      isAdminRollback,
      rollbackReason,
      completionThreshold,
    });
    res.json(instance);
  } catch (err) {
    handleError(res, err, 'Failed to transition Work Package instance');
  }
};

export const getInstanceTransitions = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const existing = await getWorkPackageInstance(req.params.id, orgId);
    if (existing.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Work Package instance not found' });
      return;
    }
    const transitions = await getAllowedInstanceTransitions(req.params.id, orgId);
    res.json(transitions);
  } catch (err) {
    handleError(res, err, 'Failed to get allowed transitions');
  }
};
