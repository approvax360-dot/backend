export type AudienceMode = 'all' | 'selected';

export function parseAudienceMode(raw?: string | null): AudienceMode {
  return raw === 'selected' ? 'selected' : 'all';
}

export function parseAudienceUserIds(raw?: string | string[] | null): string[] {
  if (Array.isArray(raw)) {
    return [...new Set(raw.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))];
  }
  try {
    const parsed = JSON.parse(raw || '[]');
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((id) => typeof id === 'string' && id.trim()).map((id: string) => id.trim()))];
  } catch {
    return [];
  }
}

export function serializeAudienceUserIds(ids: string[]): string {
  return JSON.stringify(parseAudienceUserIds(ids));
}

export function filterUsersByAudience<T extends { id: string }>(
  users: T[],
  mode: AudienceMode,
  selectedIds: string[],
): T[] {
  if (mode !== 'selected') return users;
  const allowed = new Set(selectedIds);
  return users.filter((u) => allowed.has(u.id));
}
