import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;
const TAG_LEN = 16;

const resolveKey = (): Buffer | null => {
  const raw = process.env.CALENDAR_TOKEN_KEY;
  if (!raw || raw.length < 16) return null;
  if (raw.length === 64 && /^[0-9a-f]+$/i.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  return scryptSync(raw, 'approvax-calendar-sync', 32);
};

export const isTokenCryptoConfigured = (): boolean => resolveKey() !== null;

export const encryptToken = (plaintext: string): string => {
  const key = resolveKey();
  if (!key) throw new Error('CALENDAR_TOKEN_KEY is not configured');
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
};

export const decryptToken = (ciphertext: string): string => {
  const key = resolveKey();
  if (!key) throw new Error('CALENDAR_TOKEN_KEY is not configured');
  const buf = Buffer.from(ciphertext, 'base64');
  const iv = buf.subarray(0, IV_LEN);
  const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const data = buf.subarray(IV_LEN + TAG_LEN);
  const decipher = createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
};
