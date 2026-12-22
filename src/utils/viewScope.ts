/** `me` = the viewer's own queue; `all` = every user in the viewer's org (admins only). */
export type ViewScope = 'me' | 'all';

type ScopeUser = {
  role?: string | null;
  isSuperAdmin?: boolean | null;
  organizationId?: string | null;
};

export function canViewAllScope(user: ScopeUser | undefined | null): boolean {
  if (!user) return false;
  if (user.isSuperAdmin) return true;
  // Org-wide view needs an org to bound it.
  return user.role === 'admin' && !!user.organizationId;
}

export function resolveViewScope(
  raw: unknown,
  user: ScopeUser | undefined | null,
): { scope: ViewScope } | { error: string; status: number } {
  const value = String(raw ?? 'me').toLowerCase();
  if (value !== 'me' && value !== 'all') {
    return { error: 'Invalid scope. Use me|all', status: 400 };
  }
  if (value === 'all' && !canViewAllScope(user)) {
    return { error: 'Only admins can view scope=all', status: 403 };
  }
  return { scope: value };
}
