import { DEBT_STATUS_OPTIONS } from './formatters.js';

export const CREATE_ACTION_PARAM = 'action';
export const CREATE_ACTION_VALUE = 'new';
export const DEBT_STATUS_PARAM = 'status';

export const VALID_DEBT_STATUS_VALUES = new Set(
  DEBT_STATUS_OPTIONS.map((option) => option.value)
);

/**
 * Returns true strictly when `?action=new` is present.
 * Unrecognized or empty action values never open a creation form.
 */
export const isCreateActionRequested = (searchParams) => {
  if (!searchParams || typeof searchParams.get !== 'function') {
    return false;
  }
  return searchParams.get(CREATE_ACTION_PARAM) === CREATE_ACTION_VALUE;
};

/**
 * Parses `?status=...` for the Debts page against the real supported debt statuses.
 * Returns `{ status, invalidStatus }`. Unrecognized values set `invalidStatus`
 * so the UI never silently falls back to showing unfiltered debts.
 */
export const parseDebtStatusParam = (searchParams) => {
  if (!searchParams || typeof searchParams.get !== 'function') {
    return { status: 'all', invalidStatus: null };
  }
  const raw = searchParams.get(DEBT_STATUS_PARAM);
  if (raw === null) {
    return { status: 'all', invalidStatus: null };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { status: 'all', invalidStatus: null };
  }
  if (VALID_DEBT_STATUS_VALUES.has(trimmed)) {
    return { status: trimmed, invalidStatus: null };
  }
  return { status: 'invalid', invalidStatus: trimmed };
};

/**
 * Returns a cloned URLSearchParams with `action=new` set or removed,
 * preserving all other existing query parameters.
 */
export const updateActionSearchParams = (searchParams, shouldOpen) => {
  const next = new URLSearchParams(searchParams);
  if (shouldOpen) {
    next.set(CREATE_ACTION_PARAM, CREATE_ACTION_VALUE);
  } else {
    next.delete(CREATE_ACTION_PARAM);
  }
  return next;
};

/**
 * Returns a cloned URLSearchParams with `status` updated or removed (`all`),
 * preserving all other existing query parameters.
 */
export const updateDebtStatusSearchParams = (searchParams, status) => {
  const next = new URLSearchParams(searchParams);
  if (!status || status === 'all') {
    next.delete(DEBT_STATUS_PARAM);
    return next;
  }
  if (VALID_DEBT_STATUS_VALUES.has(status)) {
    next.set(DEBT_STATUS_PARAM, status);
  }
  return next;
};

/**
 * Validates and builds a safe internal post-login redirect path preserving
 * both `pathname` and `search`. Rejects protocol-relative (`//`), backslash,
 * control-character, and external/absolute URL destinations.
 */
export const resolveSafeRedirectPath = (from, fallback = '/dashboard') => {
  let candidate = '';
  if (typeof from === 'string') {
    candidate = from;
  } else if (from && typeof from === 'object') {
    const pathname = typeof from.pathname === 'string' ? from.pathname : '';
    const search = typeof from.search === 'string' ? from.search : '';
    candidate = `${pathname}${search}`;
  }

  const trimmed = candidate.trim();
  if (!trimmed) return fallback;
  if (!trimmed.startsWith('/')) return fallback;
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return fallback;
  if (trimmed.includes('\\')) return fallback;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return fallback;

  return trimmed;
};
