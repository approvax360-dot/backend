import { Response } from 'express';
import { AuthRequestWithContext } from '../middleware/authPipeline';
import { buildAuthorizedContext } from '../middleware/authorizedContext';
import { TASK_SUMMARY_CONTRACT } from '../information/contracts/taskSummary.contract';
import { taskSummaryProvider } from '../information/providers/task/TaskSummaryProvider';

function resolveContext(req: AuthRequestWithContext) {
  return req.authorizedContext ?? buildAuthorizedContext(req);
}

export async function getTaskSummary(req: AuthRequestWithContext, res: Response): Promise<void> {
  try {
    const ctx = resolveContext(req);
    const page = parseInt(String(req.query.page ?? 1), 10) || 1;
    const pageSize = Math.min(
      parseInt(String(req.query.pageSize ?? TASK_SUMMARY_CONTRACT.defaultPageSize), 10) ||
        TASK_SUMMARY_CONTRACT.defaultPageSize,
      TASK_SUMMARY_CONTRACT.maxPageSize,
    );

    const result = await taskSummaryProvider.getPage(ctx, req, { page, pageSize });
    res.json(result);
  } catch (error) {
    console.error('[getTaskSummary]', error);
    res.status(500).json({ error: 'Failed to fetch task summary' });
  }
}
