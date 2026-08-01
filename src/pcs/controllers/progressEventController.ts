import { Response } from 'express';
import { AuthRequest } from '../../middleware/auth';
import { getUserOrganizationId } from '../../utils/organizationFilter';
import { PcsTenantError } from '../utils/pcsTenant';
import {
  createProgressEvent,
  getProgressEvent,
  listProgressEvents,
} from '../services/progressEventService';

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

export const listEvents = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const workItemId = req.query.workItemId as string | undefined;
    const workPackageInstanceId = req.query.workPackageInstanceId as string | undefined;
    res.json(
      await listProgressEvents(req.params.workfrontId, req.params.projectId, orgId, {
        workItemId,
        workPackageInstanceId,
      })
    );
  } catch (err) {
    handleError(res, err, 'Failed to list progress events');
  }
};

export const createEvent = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const userId = requireUserId(req, res);
    if (!userId) return;

    const event = await createProgressEvent({
      organizationId: orgId,
      projectId: req.params.projectId,
      workfrontId: req.params.workfrontId,
      reportedById: userId,
      ...req.body,
    });
    res.status(201).json(event);
  } catch (err) {
    handleError(res, err, 'Failed to create progress event');
  }
};

export const getEvent = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;
    const event = await getProgressEvent(req.params.eventId, orgId);
    if (
      event.projectId !== req.params.projectId ||
      event.workfrontId !== req.params.workfrontId
    ) {
      res.status(404).json({ error: 'Progress event not found' });
      return;
    }
    res.json(event);
  } catch (err) {
    handleError(res, err, 'Failed to get progress event');
  }
};
