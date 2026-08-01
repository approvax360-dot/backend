import { Response } from 'express';
import { AuthRequest } from '../../middleware/auth';
import { getUserOrganizationId } from '../../utils/organizationFilter';
import { PcsTenantError } from '../utils/pcsTenant';
import {
  createWorkItem,
  deleteWorkItem,
  getWorkItem,
  listWorkItems,
  updateWorkItem,
} from '../services/workItemService';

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

export const listItems = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const items = await listWorkItems(
      req.params.instanceId,
      req.params.projectId,
      orgId
    );
    res.json(items);
  } catch (err) {
    handleError(res, err, 'Failed to list Work Items');
  }
};

export const getItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const item = await getWorkItem(req.params.id, orgId);
    if (
      item.projectId !== req.params.projectId ||
      item.workPackageInstanceId !== req.params.instanceId
    ) {
      res.status(404).json({ error: 'Work Item not found' });
      return;
    }
    res.json(item);
  } catch (err) {
    handleError(res, err, 'Failed to get Work Item');
  }
};

export const createItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const item = await createWorkItem({
      organizationId: orgId,
      projectId: req.params.projectId,
      workPackageInstanceId: req.params.instanceId,
      ...req.body,
    });
    res.status(201).json(item);
  } catch (err) {
    handleError(res, err, 'Failed to create Work Item');
  }
};

export const updateItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const existing = await getWorkItem(req.params.id, orgId);
    if (
      existing.projectId !== req.params.projectId ||
      existing.workPackageInstanceId !== req.params.instanceId
    ) {
      res.status(404).json({ error: 'Work Item not found' });
      return;
    }
    const item = await updateWorkItem(req.params.id, orgId, req.body);
    res.json(item);
  } catch (err) {
    handleError(res, err, 'Failed to update Work Item');
  }
};

export const deleteItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    await deleteWorkItem(
      req.params.id,
      orgId,
      req.params.instanceId,
      req.params.projectId
    );
    res.status(204).send();
  } catch (err) {
    handleError(res, err, 'Failed to delete Work Item');
  }
};
