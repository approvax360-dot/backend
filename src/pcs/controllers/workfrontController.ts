import { Response } from 'express';
import { AuthRequest } from '../../middleware/auth';
import { getUserOrganizationId } from '../../utils/organizationFilter';
import { PcsTenantError } from '../utils/pcsTenant';
import {
  createWorkfront,
  createWorkfrontAssignment,
  deleteWorkfront,
  deleteWorkfrontAssignment,
  getWorkfront,
  getWorkfrontAssignment,
  listWorkfrontAssignments,
  listWorkfronts,
  updateWorkfront,
  updateWorkfrontAssignment,
} from '../services/workfrontService';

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

export const listAll = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    res.json(await listWorkfronts(req.params.projectId, orgId));
  } catch (err) {
    handleError(res, err, 'Failed to list Workfronts');
  }
};

export const getOne = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const wf = await getWorkfront(req.params.id, orgId);
    if (wf.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Workfront not found' });
      return;
    }
    res.json(wf);
  } catch (err) {
    handleError(res, err, 'Failed to get Workfront');
  }
};

export const createOne = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const wf = await createWorkfront({
      organizationId: orgId,
      projectId: req.params.projectId,
      ...req.body,
    });
    res.status(201).json(wf);
  } catch (err) {
    handleError(res, err, 'Failed to create Workfront');
  }
};

export const updateOne = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const existing = await getWorkfront(req.params.id, orgId);
    if (existing.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Workfront not found' });
      return;
    }
    res.json(await updateWorkfront(req.params.id, orgId, req.body));
  } catch (err) {
    handleError(res, err, 'Failed to update Workfront');
  }
};

export const deleteOne = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const existing = await getWorkfront(req.params.id, orgId);
    if (existing.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Workfront not found' });
      return;
    }
    await deleteWorkfront(req.params.id, orgId);
    res.status(204).send();
  } catch (err) {
    handleError(res, err, 'Failed to delete Workfront');
  }
};

export const listAssignments = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    res.json(
      await listWorkfrontAssignments(req.params.workfrontId, req.params.projectId, orgId)
    );
  } catch (err) {
    handleError(res, err, 'Failed to list Workfront assignments');
  }
};

export const createAssignment = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const assignment = await createWorkfrontAssignment({
      organizationId: orgId,
      projectId: req.params.projectId,
      workfrontId: req.params.workfrontId,
      ...req.body,
    });
    res.status(201).json(assignment);
  } catch (err) {
    handleError(res, err, 'Failed to create Workfront assignment');
  }
};

export const updateAssignment = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const existing = await getWorkfrontAssignment(req.params.assignmentId, orgId);
    if (existing.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Workfront assignment not found' });
      return;
    }
    res.json(await updateWorkfrontAssignment(req.params.assignmentId, orgId, req.body));
  } catch (err) {
    handleError(res, err, 'Failed to update Workfront assignment');
  }
};

export const deleteAssignment = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const existing = await getWorkfrontAssignment(req.params.assignmentId, orgId);
    if (existing.projectId !== req.params.projectId) {
      res.status(404).json({ error: 'Workfront assignment not found' });
      return;
    }
    await deleteWorkfrontAssignment(req.params.assignmentId, orgId);
    res.status(204).send();
  } catch (err) {
    handleError(res, err, 'Failed to delete Workfront assignment');
  }
};
