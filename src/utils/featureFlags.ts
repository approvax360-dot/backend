/**
 * Track B — Phase B6: per-domain read-path feature flags.
 *
 * Each tenant-scoped read domain switches INDEPENDENTLY so a regression in one
 * (say reminders) can be rolled back without reverting tasks. This is far safer
 * than a single global USE_ORGANIZATION_QUERY kill-switch.
 *
 * Env values (case-insensitive), per domain:
 *   off | legacy        → legacy relation-based scoping (default)
 *   shadow              → serve legacy, run V2 alongside, log diffs (B5)
 *   on | v2             → new Task.organizationId equality scoping
 *
 *   TASK_QUERY_V2=shadow
 *   REMINDER_QUERY_V2=off
 *   DOCUMENT_QUERY_V2=on
 *   CHAT_QUERY_V2=off
 *   APPROVAL_QUERY_V2=off
 *
 * DEFAULT IS 'legacy' for every domain — flipping is an explicit, env-driven act.
 */

export type QueryVersionMode = 'legacy' | 'shadow' | 'v2';

export type QueryDomain = 'task' | 'document' | 'chat' | 'reminder' | 'approval';

const ENV_KEY: Record<QueryDomain, string> = {
  task: 'TASK_QUERY_V2',
  document: 'DOCUMENT_QUERY_V2',
  chat: 'CHAT_QUERY_V2',
  reminder: 'REMINDER_QUERY_V2',
  approval: 'APPROVAL_QUERY_V2',
};

function parseMode(raw: string | undefined): QueryVersionMode {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'on':
    case 'v2':
    case 'true':
    case '1':
      return 'v2';
    case 'shadow':
      return 'shadow';
    default:
      return 'legacy';
  }
}

export function getQueryMode(domain: QueryDomain): QueryVersionMode {
  return parseMode(process.env[ENV_KEY[domain]]);
}

export function isV2(domain: QueryDomain): boolean {
  return getQueryMode(domain) === 'v2';
}

export function isShadow(domain: QueryDomain): boolean {
  return getQueryMode(domain) === 'shadow';
}

/** Snapshot of every domain's mode — used by the Migration Command Center. */
export function allQueryModes(): Record<QueryDomain, QueryVersionMode> {
  return {
    task: getQueryMode('task'),
    document: getQueryMode('document'),
    chat: getQueryMode('chat'),
    reminder: getQueryMode('reminder'),
    approval: getQueryMode('approval'),
  };
}
