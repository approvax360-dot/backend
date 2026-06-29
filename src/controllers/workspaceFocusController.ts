import { Response } from 'express';
import { AuthRequestWithContext } from '../middleware/authPipeline';
import { buildAuthorizedContext } from '../middleware/authorizedContext';
import { workspaceFocusProvider } from '../information/providers/workspace/WorkspaceFocusProvider';

function resolveContext(req: AuthRequestWithContext) {
  return req.authorizedContext ?? buildAuthorizedContext(req);
}

export async function getWorkspaceFocus(
  req: AuthRequestWithContext,
  res: Response,
): Promise<void> {
  try {
    const ctx = resolveContext(req);
    const result = await workspaceFocusProvider.getFocus(ctx, req);
    res.json(result);
  } catch (error) {
    console.error('[getWorkspaceFocus]', error);
    res.status(500).json({ error: 'Failed to fetch workspace focus' });
  }
}
