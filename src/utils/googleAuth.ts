import { OAuth2Client } from 'google-auth-library';

export type GoogleTokenPayload = {
  googleId: string;
  email: string;
  name?: string;
  emailVerified: boolean;
};

export const isGoogleAuthEnabled = (): boolean => {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  return (
    typeof clientId === 'string' &&
    clientId.length > 0 &&
    clientId.endsWith('.apps.googleusercontent.com')
  );
};

export const getGoogleClientId = (): string | undefined => {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  return isGoogleAuthEnabled() ? clientId : undefined;
};

export async function verifyGoogleIdToken(credential: string): Promise<GoogleTokenPayload | null> {
  const clientId = getGoogleClientId();
  if (!clientId) {
    throw new Error('GOOGLE_CLIENT_ID is not configured');
  }

  const client = new OAuth2Client(clientId);
  const ticket = await client.verifyIdToken({
    idToken: credential,
    audience: clientId,
  });

  const payload = ticket.getPayload();
  if (!payload?.sub || !payload.email) {
    return null;
  }

  return {
    googleId: payload.sub,
    email: payload.email,
    name: payload.name,
    emailVerified: payload.email_verified === true,
  };
}
