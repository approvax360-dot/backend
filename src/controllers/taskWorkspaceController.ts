import { Response } from 'express';
import { AuthRequestWithContext } from '../middleware/authPipeline';
import { buildAuthorizedContext } from '../middleware/authorizedContext';
import { taskWorkspaceProvider } from '../information/providers/task/TaskWorkspaceProvider';

function resolveContext(req: AuthRequestWithContext) {
  return req.authorizedContext ?? buildAuthorizedContext(req);
}

export async function getTaskWorkspace(
  req: AuthRequestWithContext,
  res: Response,
): Promise<void> {
  try {
    const ctx = resolveContext(req);
    const { id } = req.params;
    const result = await taskWorkspaceProvider.getP0(ctx, req, id);

    if ('error' in result) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    res.json(result);
  } catch (error) {
    console.error('[getTaskWorkspace]', error);
    res.status(500).json({ error: 'Failed to fetch task workspace' });
  }
}
