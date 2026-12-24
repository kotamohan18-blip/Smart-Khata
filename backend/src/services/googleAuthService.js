import { OAuth2Client } from 'google-auth-library';

const ALLOWED_ISSUERS = new Set([
  'https://accounts.google.com',
  'accounts.google.com',
]);

export class GoogleAuthError extends Error {
  constructor(status, message, code = 'GOOGLE_AUTH_FAILED') {
    super(message);
    this.name = 'GoogleAuthError';
    this.status = status;
    this.code = code;
  }
}

let oauthClient = null;
let customTicketVerifier = null;

const getClientId = () => {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  return clientId || null;
};

const getOAuthClient = () => {
  if (!oauthClient) {
    oauthClient = new OAuth2Client();
  }
  return oauthClient;
};

/**
 * Allows automated tests to substitute Google's network signature verification
 * while still running all issuer, audience, expiry, and email_verified checks.
 */
export const setGoogleTicketVerifier = (verifierFn) => {
  customTicketVerifier = verifierFn;
};

export const resetGoogleTicketVerifier = () => {
  customTicketVerifier = null;
};

export const validateGooglePayload = (payload, expectedClientId) => {
  if (!payload || typeof payload !== 'object') {
    throw new GoogleAuthError(401, 'Invalid Google ID token.');
  }

  if (!ALLOWED_ISSUERS.has(payload.iss)) {
    throw new GoogleAuthError(401, 'Invalid Google token issuer.');
  }

  if (payload.aud !== expectedClientId) {
    throw new GoogleAuthError(
      401,
      'Google token audience does not match this application.'
    );
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) {
    throw new GoogleAuthError(401, 'Google ID token has expired.');
  }

  if (typeof payload.sub !== 'string' || !payload.sub.trim()) {
    throw new GoogleAuthError(401, 'Invalid Google account identifier.');
  }

  if (payload.email_verified !== true) {
    throw new GoogleAuthError(
      403,
      'Your Google email address must be verified before signing in or linking.',
      'GOOGLE_EMAIL_NOT_VERIFIED'
    );
  }

  if (typeof payload.email !== 'string' || !payload.email.trim()) {
    throw new GoogleAuthError(401, 'Google account email is missing.');
  }

  return {
    sub: payload.sub.trim(),
    email: payload.email.trim().toLowerCase(),
    name: typeof payload.name === 'string' ? payload.name.trim() : '',
    emailVerified: true,
  };
};

export const verifyGoogleIdToken = async (idToken) => {
  const clientId = getClientId();
  if (!clientId) {
    throw new GoogleAuthError(
      503,
      'Google authentication is not configured on the server (GOOGLE_CLIENT_ID is missing).',
      'GOOGLE_NOT_CONFIGURED'
    );
  }

  if (typeof idToken !== 'string' || !idToken.trim()) {
    throw new GoogleAuthError(400, 'Google ID token is required.');
  }

  const cleanToken = idToken.trim();

  let payload;
  try {
    if (customTicketVerifier) {
      payload = await customTicketVerifier({ idToken: cleanToken, audience: clientId });
    } else {
      const ticket = await getOAuthClient().verifyIdToken({
        idToken: cleanToken,
        audience: clientId,
      });
      payload = ticket.getPayload();
    }
  } catch (error) {
    if (error instanceof GoogleAuthError) {
      throw error;
    }
    throw new GoogleAuthError(401, 'Invalid or expired Google ID token.');
  }

  return validateGooglePayload(payload, clientId);
};
