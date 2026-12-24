import crypto from 'node:crypto';

export const AUTH_COOKIE_NAME = 'smart_khata_auth';
export const CSRF_COOKIE_NAME = 'smart_khata_csrf';
export const AUTH_COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export const getCookieSecurityOptions = () => {
  const isProd = process.env.NODE_ENV === 'production';
  const rawSameSite = (process.env.COOKIE_SAME_SITE || 'lax')
    .trim()
    .toLowerCase();
  const sameSite = ['lax', 'strict', 'none'].includes(rawSameSite)
    ? rawSameSite
    : 'lax';
  const secure =
    process.env.COOKIE_SECURE === 'true' || isProd || sameSite === 'none';
  const domain =
    typeof process.env.COOKIE_DOMAIN === 'string' &&
    process.env.COOKIE_DOMAIN.trim()
      ? process.env.COOKIE_DOMAIN.trim()
      : undefined;

  return { sameSite, secure, domain };
};

export const parseCookies = (cookieHeader) => {
  const cookies = {};
  if (typeof cookieHeader !== 'string' || !cookieHeader) {
    return cookies;
  }
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(rawVal);
    } catch {
      cookies[name] = rawVal;
    }
  }
  return cookies;
};

export const attachCookiesMiddleware = (req, res, next) => {
  req.cookies = parseCookies(req.headers.cookie);
  return next();
};

export const issueCsrfCookie = (res) => {
  const csrfToken = crypto.randomBytes(32).toString('hex');
  const { sameSite, secure, domain } = getCookieSecurityOptions();
  res.cookie(CSRF_COOKIE_NAME, csrfToken, {
    httpOnly: false,
    secure,
    sameSite,
    path: '/',
    maxAge: AUTH_COOKIE_MAX_AGE_MS,
    ...(domain ? { domain } : {}),
  });
  return csrfToken;
};

export const issueAuthCookies = (res, token) => {
  const { sameSite, secure, domain } = getCookieSecurityOptions();
  res.cookie(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    secure,
    sameSite,
    path: '/',
    maxAge: AUTH_COOKIE_MAX_AGE_MS,
    ...(domain ? { domain } : {}),
  });
  return issueCsrfCookie(res);
};

export const clearAuthCookies = (res) => {
  const { sameSite, secure, domain } = getCookieSecurityOptions();
  const baseOpts = {
    secure,
    sameSite,
    path: '/',
    ...(domain ? { domain } : {}),
  };
  res.clearCookie(AUTH_COOKIE_NAME, { ...baseOpts, httpOnly: true });
  res.clearCookie(CSRF_COOKIE_NAME, { ...baseOpts, httpOnly: false });
};
