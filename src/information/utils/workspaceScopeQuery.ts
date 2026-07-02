import { AuthRequest } from '../../middleware/auth';
import { buildTaskListWhere } from '../../utils/taskListQuery';

/** Focus-card filters — stripped when building scope for bucket counts. */
const FOCUS_CARD_PARAMS = new Set([
  'showNeedsAttentionOnly',
  'showCompletedThisMonthOnly',
  'showOverdueOnly',
  'dueDateFrom',
  'dueDateTo',
  'status',
]);

export async function buildWorkspaceScopeWhere(
  req: AuthRequest,
): Promise<Record<string, unknown>> {
  const savedQuery = { ...req.query };
  const scopedQuery: Record<string, unknown> = { ...req.query };
  for (const key of FOCUS_CARD_PARAMS) {
    delete scopedQuery[key];
  }
  req.query = scopedQuery as AuthRequest['query'];
  try {
    return await buildTaskListWhere(req);
  } finally {
    req.query = savedQuery;
  }
}

export async function buildWorkspaceScopeWhereWithStatus(
  req: AuthRequest,
  status: string,
): Promise<Record<string, unknown>> {
  const savedQuery = { ...req.query };
  const scopedQuery: Record<string, unknown> = { ...req.query, status };
  for (const key of FOCUS_CARD_PARAMS) {
    delete scopedQuery[key];
  }
  req.query = scopedQuery as AuthRequest['query'];
  try {
    return await buildTaskListWhere(req);
  } finally {
    req.query = savedQuery;
  }
}
