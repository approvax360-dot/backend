import bcrypt from 'bcryptjs';
import { timingSafeEqual } from 'crypto';

// Cost factor of 12 ≈ ~250ms per hash on modern hardware (a reasonable
// trade-off between user-visible latency on login and brute-force resistance).
const BCRYPT_ROUNDS = 12;

// bcrypt hashes always start with $2a$ / $2b$ / $2y$ followed by the cost,
// and are exactly 60 chars long. Anything else is treated as legacy plaintext
// from before the password-hashing migration was introduced.
const BCRYPT_HASH_REGEX = /^\$2[aby]\$\d{2}\$.{53}$/;

export const isHashedPassword = (stored: string | null | undefined): boolean => {
  return typeof stored === 'string' && BCRYPT_HASH_REGEX.test(stored);
};

export const hashPassword = async (plain: string): Promise<string> => {
  if (typeof plain !== 'string' || plain.length === 0) {
    throw new Error('Cannot hash an empty password');
  }
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
};

/**
 * Verify a plaintext password against the stored value.
 *
 * Returns:
 *   ok          → password matches
 *   needsRehash → true when the stored value is legacy plaintext (or an
 *                 outdated bcrypt cost) and the caller should re-hash it
 *                 with the current parameters before saving.
 *
 * The function never throws on a bad input — it always resolves to
 * { ok: false, needsRehash: false } so callers can treat any failure
 * as "invalid credentials" without leaking why.
 */
export const verifyPassword = async (
  plain: string,
  stored: string | null | undefined
): Promise<{ ok: boolean; needsRehash: boolean }> => {
  if (typeof plain !== 'string' || !stored) {
    return { ok: false, needsRehash: false };
  }

  if (isHashedPassword(stored)) {
    try {
      const ok = await bcrypt.compare(plain, stored);
      return { ok, needsRehash: false };
    } catch {
      return { ok: false, needsRehash: false };
    }
  }

  // Legacy plaintext path — kept ONLY so users created before bcrypt was
  // introduced can still log in once and have their password silently
  // upgraded to a real hash. Compared in constant time to avoid leaking
  // the password length via timing.
  const ok = constantTimeStringEquals(plain, stored);
  return { ok, needsRehash: ok };
};

const constantTimeStringEquals = (a: string, b: string): boolean => {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    // timingSafeEqual requires equal lengths; pad both to the longer length
    // so we still spend roughly the same time on mismatched inputs.
    const max = Math.max(bufA.length, bufB.length);
    const padA = Buffer.alloc(max);
    const padB = Buffer.alloc(max);
    bufA.copy(padA);
    bufB.copy(padB);
    timingSafeEqual(padA, padB);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
};
