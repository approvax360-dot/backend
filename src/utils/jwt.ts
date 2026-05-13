import jwt, { SignOptions, JwtPayload } from 'jsonwebtoken';
import { randomBytes } from 'crypto';

// Auth tokens are signed JWTs (HS256). The signing key is loaded once at
// module load — fail fast if it is not configured for production deploys.
const isProduction = process.env.NODE_ENV === 'production';

const resolveSecret = (): string => {
  const fromEnv = process.env.JWT_SECRET;
  if (fromEnv && fromEnv.length >= 32) {
    return fromEnv;
  }

  if (isProduction) {
    // Refuse to start the server in production with a missing or weak secret.
    // Without this guard a misconfigured deploy would silently sign tokens
    // with a guessable key and effectively disable authentication.
    throw new Error(
      'JWT_SECRET must be set to a value of at least 32 characters in production'
    );
  }

  // Development convenience: generate a random per-process secret so dev
  // boots without setup. Tokens issued before a server restart become
  // invalid afterwards, which mirrors how a rotated production key would
  // behave and surfaces token-handling bugs early.
  const generated = randomBytes(48).toString('hex');
  // eslint-disable-next-line no-console
  console.warn(
    '[jwt] JWT_SECRET is missing or too short. Using a random per-process secret. ' +
      'Set JWT_SECRET (>=32 chars) in your environment to persist sessions across restarts.'
  );
  return generated;
};

const JWT_SECRET = resolveSecret();
const JWT_EXPIRES_IN = (process.env.JWT_EXPIRES_IN || '7d') as SignOptions['expiresIn'];
const JWT_ISSUER = process.env.JWT_ISSUER || 'approvax360';

export interface AuthTokenPayload {
  userId: string;
  role: string;
  organizationId?: string;
  /** Session generation; must match User.tokenVersion or the token is rejected. */
  tv?: number;
}

export const signAuthToken = (
  payload: AuthTokenPayload,
  options?: { expiresIn?: SignOptions['expiresIn'] }
): string => {
  const body: Record<string, unknown> = {
    userId: payload.userId,
    role: payload.role,
    ...(payload.organizationId !== undefined && { organizationId: payload.organizationId }),
    tv: payload.tv ?? 0,
  };
  return jwt.sign(body, JWT_SECRET, {
    expiresIn: options?.expiresIn ?? JWT_EXPIRES_IN,
    issuer: JWT_ISSUER,
    subject: payload.userId,
  });
};

/**
 * Verify a JWT and return its payload, or null on any failure.
 * Never throws — callers treat null as "invalid token".
 */
export const verifyAuthToken = (token: string): AuthTokenPayload | null => {
  try {
    const decoded = jwt.verify(token, JWT_SECRET, {
      issuer: JWT_ISSUER,
    }) as JwtPayload & AuthTokenPayload;

    if (!decoded || typeof decoded.userId !== 'string') {
      return null;
    }

    const tvRaw = (decoded as { tv?: unknown }).tv;
    const tv =
      typeof tvRaw === 'number' && Number.isFinite(tvRaw)
        ? Math.floor(tvRaw)
        : 0;

    return {
      userId: decoded.userId,
      role: decoded.role,
      organizationId: decoded.organizationId,
      tv,
    };
  } catch {
    return null;
  }
};
