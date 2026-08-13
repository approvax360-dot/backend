import { AuthorizedContext } from '../middleware/authorizedContext';

export type AccessScope = 'none' | 'own' | 'all';
export type ResourceType = 'task' | 'subtask' | (string & {});
export type ResourceAction = 'view' | 'create' | 'edit' | 'delete' | (string & {});

export interface AuthorizationSubject extends AuthorizedContext {}

export interface ResourceContext {
  resourceId?: string;
  organizationId: string | null;
  departmentId?: string | null;
  creatorId?: string | null;
  assigneeId?: string | null;
  parentCreatorId?: string | null;
  parentAssigneeId?: string | null;
  approverIds?: string[];
  participantIds?: string[];
  projectId?: string | null;
  folderId?: string | null;
}

export interface AuthorizationRequest {
  subject: AuthorizationSubject;
  resourceType: ResourceType;
  action: ResourceAction;
  context: ResourceContext;
  audit?: boolean;
}

export interface AuthorizationDecision {
  allowed: boolean;
  scope: AccessScope;
  reason: string;
  source:
    | 'super_admin'
    | 'admin'
    | 'tenant'
    | 'membership_override'
    | 'access_profile'
    | 'legacy_policy'
    | 'default_deny';
}

export interface ResourcePolicy {
  resourceType: ResourceType;
  isOwn(
    subject: AuthorizationSubject,
    action: ResourceAction,
    context: ResourceContext,
  ): boolean;
  legacyAuthorize(
    subject: AuthorizationSubject,
    action: ResourceAction,
    context: ResourceContext,
  ): boolean;
}
