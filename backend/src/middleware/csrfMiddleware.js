import crypto from 'node:crypto';
import { AUTH_COOKIE_NAME, CSRF_COOKIE_NAME } from '../config/cookies.js';
import { getAllowedCorsOrigins } from '../config/security.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const timingSafeStringEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) {
    return false;
  }
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
};

const extractRequestOrigin = (req) => {
  const originHeader = req.headers.origin;
  if (typeof originHeader === 'string' && originHeader.trim()) {
    return originHeader.trim().replace(/\/+$/, '');
  }
  const refererHeader = req.headers.referer;
  if (typeof refererHeader === 'string' && refererHeader.trim()) {
    try {
      return new URL(refererHeader).origin.replace(/\/+$/, '');
    } catch {
      return 'INVALID_REFERER';
    }
  }
  return null;
};

/**
 * CSRF protection for cookie-authenticated state-changing requests:
 * 1. Validates Origin/Referer against the explicit CORS allowlist whenever present.
 * 2. When an authentication cookie (`smart_khata_auth`) is present on a
 *    state-changing request (POST/PUT/PATCH/DELETE), requires a matching
 *    double-submit `X-CSRF-Token` header and `smart_khata_csrf` cookie.
 */
export const csrfProtection = (req, res, next) => {
  if (SAFE_METHODS.has(req.method)) {
    return next();
  }

  const requestOrigin = extractRequestOrigin(req);
  if (requestOrigin) {
    const allowedOrigins = getAllowedCorsOrigins();
    if (!allowedOrigins.includes(requestOrigin)) {
      return res.status(403).json({
        error: 'Untrusted request origin',
      });
    }
  }

  const hasAuthCookie = Boolean(req.cookies && req.cookies[AUTH_COOKIE_NAME]);
  if (!hasAuthCookie) {
    return next();
  }

  const cookieCsrf = req.cookies?.[CSRF_COOKIE_NAME];
  const headerCsrf = req.headers['x-csrf-token'];

  if (!timingSafeStringEqual(cookieCsrf, headerCsrf)) {
    return res.status(403).json({
      error: 'Invalid or missing CSRF token',
    });
  }

  return next();
};
