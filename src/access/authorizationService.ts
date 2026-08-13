import prisma from '../database';
import { getResourcePolicy } from './policyRegistry';
import {
  AccessScope,
  AuthorizationDecision,
  AuthorizationRequest,
  ResourceAction,
  ResourceType,
} from './types';

const VALID_SCOPES = new Set<AccessScope>(['none', 'own', 'all']);

const asScope = (value: string | null | undefined): AccessScope | null =>
  value && VALID_SCOPES.has(value as AccessScope) ? (value as AccessScope) : null;

const recordDecision = async (
  request: AuthorizationRequest,
  decision: AuthorizationDecision,
): Promise<void> => {
  if (!request.audit || !request.subject.organizationId) return;
  if (decision.allowed && request.action === 'view') return;

  try {
    await prisma.authorizationAudit.create({
      data: {
        organizationId: request.subject.organizationId,
        actorId: request.subject.userId,
        eventType: 'decision',
        resourceType: request.resourceType,
        resourceId: request.context.resourceId,
        action: request.action,
        decision: decision.allowed ? 'allow' : 'deny',
        reason: decision.reason,
        metadata: JSON.stringify({
          source: decision.source,
          scope: decision.scope,
          departmentId: request.context.departmentId ?? null,
        }),
      },
    });
  } catch (error) {
    console.error('[access-rights] Failed to record authorization audit', error);
  }
};

const finish = async (
  request: AuthorizationRequest,
  decision: AuthorizationDecision,
): Promise<AuthorizationDecision> => {
  await recordDecision(request, decision);
  return decision;
};

export const resolveMembershipScope = async (
  userId: string,
  organizationId: string,
  departmentId: string,
  resourceType: ResourceType,
  action: ResourceAction,
): Promise<{ scope: AccessScope; source: 'membership_override' | 'access_profile' } | null> => {
  const membership = await prisma.departmentMembership.findUnique({
    where: { userId_departmentId: { userId, departmentId } },
    include: {
      accessProfile: {
        include: {
          capabilities: {
            where: { resourceType, action },
          },
        },
      },
      overrides: {
        where: {
          resourceType,
          action,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
      },
    },
  });

  if (!membership || membership.organizationId !== organizationId) return null;

  const overrideScope = asScope(membership.overrides[0]?.scope);
  if (overrideScope) return { scope: overrideScope, source: 'membership_override' };

  const profileScope = asScope(membership.accessProfile.capabilities[0]?.scope);
  if (profileScope) return { scope: profileScope, source: 'access_profile' };
  return null;
};

export const authorize = async (
  request: AuthorizationRequest,
): Promise<AuthorizationDecision> => {
  const { subject, resourceType, action, context } = request;
  const policy = getResourcePolicy(resourceType);

  if (!policy) {
    return finish(request, {
      allowed: false,
      scope: 'none',
      reason: `No authorization policy is registered for ${resourceType}`,
      source: 'default_deny',
    });
  }

  if (subject.isSuperAdmin) {
    return finish(request, {
      allowed: true,
      scope: 'all',
      reason: 'Super administrator bypass',
      source: 'super_admin',
    });
  }

  if (
    !subject.organizationId ||
    !context.organizationId ||
    subject.organizationId !== context.organizationId
  ) {
    return finish(request, {
      allowed: false,
      scope: 'none',
      reason: 'Resource belongs to a different organization',
      source: 'tenant',
    });
  }

  if (subject.role === 'admin') {
    return finish(request, {
      allowed: true,
      scope: 'all',
      reason: 'Organization administrator bypass',
      source: 'admin',
    });
  }

  if (context.departmentId) {
    const resolved = await resolveMembershipScope(
      subject.userId,
      subject.organizationId,
      context.departmentId,
      resourceType,
      action,
    );

    if (resolved) {
      const allowed =
        resolved.scope === 'all' ||
        (resolved.scope === 'own' && policy.isOwn(subject, action, context));
      return finish(request, {
        allowed,
        scope: resolved.scope,
        reason: allowed
          ? `${resolved.scope} scope permits this action`
          : `${resolved.scope} scope does not permit this resource relationship`,
        source: resolved.source,
      });
    }
  }

  const legacyAllowed = policy.legacyAuthorize(subject, action, context);
  return finish(request, {
    allowed: legacyAllowed,
    scope: legacyAllowed ? 'own' : 'none',
    reason: legacyAllowed
      ? 'Legacy compatibility policy permits this action'
      : 'No applicable membership capability or legacy relationship',
    source: 'legacy_policy',
  });
};

export const assertAuthorized = async (request: AuthorizationRequest): Promise<void> => {
  const decision = await authorize({ ...request, audit: request.audit ?? true });
  if (!decision.allowed) {
    const error = new Error(decision.reason) as Error & {
      statusCode?: number;
      decision?: AuthorizationDecision;
    };
    error.statusCode = 403;
    error.decision = decision;
    throw error;
  }
};
