import { AuthRequest } from './auth';

/** Resolved identity + tenant scope for Information Providers. */
export interface AuthorizedContext {
  userId: string;
  organizationId: string | null;
  role: string;
  isSuperAdmin: boolean;
  email: string;
  name: string;
}

export function isAuthPipelineEnabled(): boolean {
  return (process.env.USE_AUTH_PIPELINE ?? 'true').trim().toLowerCase() !== 'false';
}

export function buildAuthorizedContext(req: AuthRequest): AuthorizedContext {
  const user = req.user!;
  return {
    userId: user.userId,
    organizationId: user.organizationId ?? null,
    role: user.role,
    isSuperAdmin: !!user.isSuperAdmin,
    email: user.email,
    name: user.name,
  };
}
