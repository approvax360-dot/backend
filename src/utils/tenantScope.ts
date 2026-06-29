import { AuthorizedContext } from '../middleware/authorizedContext';
import { isV2 } from './featureFlags';

export type TenantDomain = 'task' | 'approval' | 'document' | 'comment' | 'chat' | 'reminder';

/**
 * Single owner for tenant filters on reads (Gate 1 G1.2).
 * Repositories call this — never ad-hoc org checks in controllers.
 */
export function tenantScopeFor(
  domain: TenantDomain,
  ctx: AuthorizedContext,
): { organizationId?: string } {
  if (ctx.isSuperAdmin) {
    return {};
  }

  if (!ctx.organizationId) {
    return {};
  }

  if (domain === 'approval' && isV2('approval')) {
    return { organizationId: ctx.organizationId };
  }

  if (domain === 'task' && isV2('task')) {
    return { organizationId: ctx.organizationId };
  }

  // Legacy domains fall back to empty — callers add relation-based filters.
  return {};
}

/** Document approvals scope via project org when approval V2 is not on DocumentApprover rows. */
export function documentApprovalOrgFilter(ctx: AuthorizedContext): Record<string, unknown> {
  if (ctx.isSuperAdmin || !ctx.organizationId) {
    return {};
  }
  if (isV2('approval')) {
    return {
      document: {
        project: { organizationId: ctx.organizationId },
      },
    };
  }
  return {};
}

/** Due-date requests: scope via parent task org when task V2 or approval V2 is on. */
export function dueDateChangeOrgFilter(ctx: AuthorizedContext): Record<string, unknown> {
  if (ctx.isSuperAdmin || !ctx.organizationId) {
    return {};
  }
  if (isV2('approval') || isV2('task')) {
    return {
      task: { organizationId: ctx.organizationId },
    };
  }
  return {};
}
