/**
 * Centralized security configuration helpers for Smart Khata backend.
 * - Explicit CORS origin allowlist (never wildcard `*`)
 * - Deliberate proxy trust (default `false` so client X-Forwarded-For cannot spoof IP)
 * - Configurable JSON body size limit
 * - Fail-closed production secret/config validation
 */

const DEFAULT_DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

export const getAllowedCorsOrigins = () => {
  const rawList = (process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  for (const origin of rawList) {
    if (origin === '*') {
      throw new Error('Wildcard "*" is not permitted in CORS_ALLOWED_ORIGINS');
    }
  }

  if (rawList.length > 0) {
    return [...new Set(rawList)];
  }

  if (process.env.NODE_ENV === 'production') {
    return [];
  }

  return [...DEFAULT_DEV_ORIGINS];
};

export const resolveTrustProxy = () => {
  const raw = process.env.TRUST_PROXY;
  if (typeof raw !== 'string' || !raw.trim()) {
    return false;
  }
  const clean = raw.trim().toLowerCase();
  if (clean === 'false' || clean === '0') return false;
  if (clean === 'true') return true;
  if (/^\d+$/.test(clean)) return Number(clean);
  return raw.trim();
};

export const getJsonBodyLimit = () =>
  (process.env.JSON_BODY_LIMIT || '100kb').trim() || '100kb';

export const validateProductionSecurityConfig = () => {
  if (process.env.NODE_ENV !== 'production') {
    return;
  }

  const jwtSecret = (process.env.JWT_SECRET || '').trim();
  if (!jwtSecret || jwtSecret.length < 32) {
    throw new Error(
      'Production startup aborted: JWT_SECRET must be set and at least 32 characters long.'
    );
  }

  const mongoUri = (process.env.MONGO_URI || '').trim();
  if (!mongoUri) {
    throw new Error(
      'Production startup aborted: MONGO_URI must be explicitly configured.'
    );
  }

  const origins = getAllowedCorsOrigins();
  if (origins.length === 0) {
    throw new Error(
      'Production startup aborted: CORS_ALLOWED_ORIGINS must be configured.'
    );
  }

  const rawSameSite = (process.env.COOKIE_SAME_SITE || 'lax')
    .trim()
    .toLowerCase();
  if (!['lax', 'strict', 'none'].includes(rawSameSite)) {
    throw new Error(
      'Production startup aborted: COOKIE_SAME_SITE must be lax, strict, or none.'
    );
  }
};
