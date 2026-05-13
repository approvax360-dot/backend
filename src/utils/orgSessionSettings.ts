/**
 * Session-related flags stored on Organization.settings (JSON string).
 * Admins configure these via PUT /organizations/settings.
 */

export type OrgSessionPolicies = {
  /** No API activity for this many minutes → 401. Null/undefined = disabled. */
  idleTimeoutMinutes: number | null;
  /**
   * Upper bound on JWT lifetime from login, in minutes (e.g. 480 = 8h).
   * Null/undefined = use server default JWT_EXPIRES_IN only.
   */
  absoluteMaxMinutes: number | null;
};

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

export function parseOrgSessionPolicies(settingsJson: string | null | undefined): OrgSessionPolicies {
  if (!settingsJson || typeof settingsJson !== 'string') {
    return { idleTimeoutMinutes: null, absoluteMaxMinutes: null };
  }
  try {
    const raw = JSON.parse(settingsJson) as Record<string, unknown>;
    let idleTimeoutMinutes: number | null = null;
    let absoluteMaxMinutes: number | null = null;

    const idle = raw.sessionIdleTimeoutMinutes;
    if (idle === null || idle === undefined) {
      idleTimeoutMinutes = null;
    } else if (typeof idle === 'number' && Number.isFinite(idle) && idle > 0) {
      idleTimeoutMinutes = clamp(Math.floor(idle), 1, 24 * 60);
    }

    const abs = raw.sessionAbsoluteMaxMinutes;
    if (abs === null || abs === undefined) {
      absoluteMaxMinutes = null;
    } else if (typeof abs === 'number' && Number.isFinite(abs) && abs > 0) {
      absoluteMaxMinutes = clamp(Math.floor(abs), 5, 60 * 24 * 30);
    }

    return { idleTimeoutMinutes, absoluteMaxMinutes };
  } catch {
    return { idleTimeoutMinutes: null, absoluteMaxMinutes: null };
  }
}
