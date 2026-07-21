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

/**
 * Build the same Prisma where-clause the task list uses for a focus-card preset
 * (project/folder/meMode scope only — no other toolbar filters).
 */
export async function buildWorkspaceScopeWhereWithFocusPreset(
  req: AuthRequest,
  preset: 'showCompletedThisMonthOnly' | 'showNeedsAttentionOnly' | 'showOverdueOnly',
): Promise<Record<string, unknown>> {
  const savedQuery = { ...req.query };
  const scopedQuery: Record<string, unknown> = { ...req.query };
  for (const key of FOCUS_CARD_PARAMS) {
    delete scopedQuery[key];
  }
  scopedQuery[preset] = 'true';
  req.query = scopedQuery as AuthRequest['query'];
  try {
    return await buildTaskListWhere(req);
  } finally {
    req.query = savedQuery;
  }
}
