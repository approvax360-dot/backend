import type { Response } from 'express';

/**
 * When true, unauthenticated public registration is allowed:
 *   POST /api/auth/signup
 *   POST /api/organizations/signup
 *   GET  /api/organizations/check-slug
 *
 * Default: false — accounts and orgs are provisioned by admins / invites only.
 * Set ALLOW_OPEN_PUBLIC_REGISTRATION=true in .env to re-enable self-service.
 */
export const isOpenPublicRegistrationEnabled = (): boolean =>
  process.env.ALLOW_OPEN_PUBLIC_REGISTRATION === 'true';

export const sendPublicRegistrationDisabled = (res: Response): void => {
  res.status(403).json({
    error: 'Self-service registration is not available.',
    code: 'PUBLIC_REGISTRATION_DISABLED',
    message: 'Please contact us to get access.',
  });
};
